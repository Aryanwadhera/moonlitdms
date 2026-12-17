/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as audit from "../audit.js";
import type * as connections from "../connections.js";
import type * as crons from "../crons.js";
import type * as devices from "../devices.js";
import type * as files from "../files.js";
import type * as http from "../http.js";
import type * as insurance from "../insurance.js";
import type * as lib_actor from "../lib/actor.js";
import type * as lib_audit from "../lib/audit.js";
import type * as lib_auth from "../lib/auth.js";
import type * as lib_crypto from "../lib/crypto.js";
import type * as lib_errors from "../lib/errors.js";
import type * as lib_http from "../lib/http.js";
import type * as lib_ops from "../lib/ops.js";
import type * as lib_tickets from "../lib/tickets.js";
import type * as lib_validate from "../lib/validate.js";
import type * as locations from "../locations.js";
import type * as mdm_ops from "../mdm/ops.js";
import type * as reports from "../reports.js";
import type * as rpc from "../rpc.js";
import type * as security from "../security.js";
import type * as shared from "../shared.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  audit: typeof audit;
  connections: typeof connections;
  crons: typeof crons;
  devices: typeof devices;
  files: typeof files;
  http: typeof http;
  insurance: typeof insurance;
  "lib/actor": typeof lib_actor;
  "lib/audit": typeof lib_audit;
  "lib/auth": typeof lib_auth;
  "lib/crypto": typeof lib_crypto;
  "lib/errors": typeof lib_errors;
  "lib/http": typeof lib_http;
  "lib/ops": typeof lib_ops;
  "lib/tickets": typeof lib_tickets;
  "lib/validate": typeof lib_validate;
  locations: typeof locations;
  "mdm/ops": typeof mdm_ops;
  reports: typeof reports;
  rpc: typeof rpc;
  security: typeof security;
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
