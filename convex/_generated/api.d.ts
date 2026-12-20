/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as agent_auth from "../agent/auth.js";
import type * as agent_bootstrap from "../agent/bootstrap.js";
import type * as agent_catalog from "../agent/catalog.js";
import type * as agent_catalogCore from "../agent/catalogCore.js";
import type * as agent_catalogNode from "../agent/catalogNode.js";
import type * as agent_core from "../agent/core.js";
import type * as agent_enroll from "../agent/enroll.js";
import type * as agent_help from "../agent/help.js";
import type * as agent_http from "../agent/http.js";
import type * as agent_live from "../agent/live.js";
import type * as agent_migrations from "../agent/migrations.js";
import type * as agent_ops from "../agent/ops.js";
import type * as agent_pin from "../agent/pin.js";
import type * as agent_policies from "../agent/policies.js";
import type * as agent_policyCore from "../agent/policyCore.js";
import type * as agent_staffCode from "../agent/staffCode.js";
import type * as agent_telemetry from "../agent/telemetry.js";
import type * as agent_util from "../agent/util.js";
import type * as apiKeys from "../apiKeys.js";
import type * as audit from "../audit.js";
import type * as connections from "../connections.js";
import type * as crons from "../crons.js";
import type * as devices from "../devices.js";
import type * as ext from "../ext.js";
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
import type * as lib_scan from "../lib/scan.js";
import type * as lib_sha256 from "../lib/sha256.js";
import type * as lib_tickets from "../lib/tickets.js";
import type * as lib_validate from "../lib/validate.js";
import type * as locations from "../locations.js";
import type * as mdm_amapi from "../mdm/amapi.js";
import type * as mdm_catalog from "../mdm/catalog.js";
import type * as mdm_commands from "../mdm/commands.js";
import type * as mdm_connect from "../mdm/connect.js";
import type * as mdm_enroll from "../mdm/enroll.js";
import type * as mdm_env from "../mdm/env.js";
import type * as mdm_fake from "../mdm/fake.js";
import type * as mdm_ops from "../mdm/ops.js";
import type * as mdm_policies from "../mdm/policies.js";
import type * as mdm_provider from "../mdm/provider.js";
import type * as mdm_pubsub from "../mdm/pubsub.js";
import type * as mdm_status from "../mdm/status.js";
import type * as mdm_sync from "../mdm/sync.js";
import type * as mdm_util from "../mdm/util.js";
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
  "agent/auth": typeof agent_auth;
  "agent/bootstrap": typeof agent_bootstrap;
  "agent/catalog": typeof agent_catalog;
  "agent/catalogCore": typeof agent_catalogCore;
  "agent/catalogNode": typeof agent_catalogNode;
  "agent/core": typeof agent_core;
  "agent/enroll": typeof agent_enroll;
  "agent/help": typeof agent_help;
  "agent/http": typeof agent_http;
  "agent/live": typeof agent_live;
  "agent/migrations": typeof agent_migrations;
  "agent/ops": typeof agent_ops;
  "agent/pin": typeof agent_pin;
  "agent/policies": typeof agent_policies;
  "agent/policyCore": typeof agent_policyCore;
  "agent/staffCode": typeof agent_staffCode;
  "agent/telemetry": typeof agent_telemetry;
  "agent/util": typeof agent_util;
  apiKeys: typeof apiKeys;
  audit: typeof audit;
  connections: typeof connections;
  crons: typeof crons;
  devices: typeof devices;
  ext: typeof ext;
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
  "lib/scan": typeof lib_scan;
  "lib/sha256": typeof lib_sha256;
  "lib/tickets": typeof lib_tickets;
  "lib/validate": typeof lib_validate;
  locations: typeof locations;
  "mdm/amapi": typeof mdm_amapi;
  "mdm/catalog": typeof mdm_catalog;
  "mdm/commands": typeof mdm_commands;
  "mdm/connect": typeof mdm_connect;
  "mdm/enroll": typeof mdm_enroll;
  "mdm/env": typeof mdm_env;
  "mdm/fake": typeof mdm_fake;
  "mdm/ops": typeof mdm_ops;
  "mdm/policies": typeof mdm_policies;
  "mdm/provider": typeof mdm_provider;
  "mdm/pubsub": typeof mdm_pubsub;
  "mdm/status": typeof mdm_status;
  "mdm/sync": typeof mdm_sync;
  "mdm/util": typeof mdm_util;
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
