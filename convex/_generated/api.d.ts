/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as mdm_amapi from "../mdm/amapi.js";
import type * as mdm_commands from "../mdm/commands.js";
import type * as mdm_connect from "../mdm/connect.js";
import type * as mdm_enroll from "../mdm/enroll.js";
import type * as mdm_fake from "../mdm/fake.js";
import type * as mdm_ops from "../mdm/ops.js";
import type * as mdm_policies from "../mdm/policies.js";
import type * as mdm_provider from "../mdm/provider.js";
import type * as mdm_pubsub from "../mdm/pubsub.js";
import type * as mdm_schema from "../mdm/schema.js";
import type * as mdm_status from "../mdm/status.js";
import type * as mdm_sync from "../mdm/sync.js";
import type * as mdm_util from "../mdm/util.js";
import type * as shared from "../shared.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  "mdm/amapi": typeof mdm_amapi;
  "mdm/commands": typeof mdm_commands;
  "mdm/connect": typeof mdm_connect;
  "mdm/enroll": typeof mdm_enroll;
  "mdm/fake": typeof mdm_fake;
  "mdm/ops": typeof mdm_ops;
  "mdm/policies": typeof mdm_policies;
  "mdm/provider": typeof mdm_provider;
  "mdm/pubsub": typeof mdm_pubsub;
  "mdm/schema": typeof mdm_schema;
  "mdm/status": typeof mdm_status;
  "mdm/sync": typeof mdm_sync;
  "mdm/util": typeof mdm_util;
  shared: typeof shared;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
