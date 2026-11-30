// POST /users and PUT /users/{userId}/profile. Vault-only field names are
// rejected by the shared schemas; responses carry field names, never values.
// Guests create guest users (quota-limited) and may change only those.

import { CreateUserBodySchema, UpdateProfileBodySchema } from "@govagent/shared";
import type { CreateUserResponse, UpdateProfileResponse } from "../lib/api-types.js";
import type { RouteHandler } from "./app.js";
import { guestMark, mayUse, takeGuestQuota } from "./guest.js";
import { json, notFound, pathParam, readJsonBody, UUID_PATTERN, validate } from "./io.js";

export const createUser: RouteHandler = async (event, deps, caller) => {
  const { profile } = validate(CreateUserBodySchema, readJsonBody(event));
  await takeGuestQuota(deps, caller, "users");
  const userId = deps.newId();
  await deps.store.putUser({ userId, profile, createdAt: deps.clock.now().toISOString(), ...guestMark(caller) });
  const body: CreateUserResponse = { userId };
  return json(201, body);
};

export const updateProfile: RouteHandler = async (event, deps, caller) => {
  const userId = pathParam(event, "userId", UUID_PATTERN, "user");
  const { profile } = validate(UpdateProfileBodySchema, readJsonBody(event));
  // A guest gets the same 404 for an owner's user as for an unknown id.
  if (caller.kind === "guest" && !mayUse(caller, await deps.store.getUser(userId))) throw notFound("user");
  const user = await deps.store.patchProfile(userId, profile.set, profile.remove);
  if (!user) throw notFound("user");
  const body: UpdateProfileResponse = { userId, profileFields: Object.keys(user.profile).sort() };
  return json(200, body);
};
