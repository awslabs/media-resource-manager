// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

'use strict';

// Shared authorization helpers for API Gateway Lambda integrations.
//
// The JWT authorizer (lambda/jwt-authorizer) stamps `isAdmin` and `username`
// into event.requestContext.authorizer. API Gateway serialises authorizer
// context values to strings, so `isAdmin` arrives as the string 'true' /
// 'false' rather than a boolean. These helpers normalise that and return
// ready-to-use responses so handler call sites can stay minimal:
//
//   const denial = requireAdmin(event);
//   if (denial) return denial;
//
// Denial responses carry the same CORS headers the rest of the handlers use,
// so a rejected caller still sees a well-formed cross-origin response.
//
// Lambdas load it with require('../shared/authz'). Their CDK definition must
// use lambdaCodeWithShared('<dir>') (lib/lambda-code.ts), so that shared/ is
// in their package. Regional hub Lambdas can't use it: a hub builds each of
// them from its own folder.

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type,X-Amz-Date,Authorization,X-Api-Key,X-Amz-Security-Token',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS'
};

function getCallerIdentity(event) {
  const authorizer = (event && event.requestContext && event.requestContext.authorizer) || {};
  const isAdmin = authorizer.isAdmin === 'true' || authorizer.isAdmin === true;
  const username = authorizer.username || authorizer.userId || null;
  return {
    username,
    isAdmin,
    federated: authorizer.federated === 'true' || authorizer.federated === true,
    email: authorizer.email || null,
    tokenType: authorizer.tokenType || null
  };
}

const IDENTITY_CENTER_PREFIX = 'IdentityCenter_';

/**
 * The assignment ids the caller answers to: their own id, plus, for a
 * federated Identity Center sign-in (IdentityCenter_<email>), the bare
 * <email> that the Identity Center sync assigns before the first sign-in.
 */
function assigneeIds(event) {
  const { username, federated } = getCallerIdentity(event);
  if (!username) return [];
  const ids = [username];
  if (federated && username.startsWith(IDENTITY_CENTER_PREFIX) &&
      username.length > IDENTITY_CENTER_PREFIX.length) {
    ids.push(username.slice(IDENTITY_CENTER_PREFIX.length));
  }
  return ids;
}

/**
 * True when assignedUserId is one of the caller's assignee ids. The whole id
 * is compared, ignoring case.
 */
function isAssignee(event, assignedUserId) {
  if (typeof assignedUserId !== 'string' || !assignedUserId) return false;
  const assigned = assignedUserId.toLowerCase();
  return assigneeIds(event).some(id => id.toLowerCase() === assigned);
}

function forbidden(reason) {
  return {
    statusCode: 403,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS },
    body: JSON.stringify({ error: reason })
  };
}

function unauthorized(reason) {
  return {
    statusCode: 401,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS },
    body: JSON.stringify({ error: reason })
  };
}

/**
 * Return a 403 response object when the caller is not an administrator;
 * otherwise return null. Handlers early-return the response:
 *
 *   const denial = requireAdmin(event);
 *   if (denial) return denial;
 */
function requireAdmin(event) {
  const { isAdmin } = getCallerIdentity(event);
  if (!isAdmin) {
    return forbidden('Access denied. Administrator privileges required.');
  }
  return null;
}

/**
 * Return a 403 response object when the caller is neither the target user
 * nor an administrator; otherwise return null. `targetUsername` is compared
 * to the caller's own authenticated username from the authorizer context;
 * the body-supplied username must NOT be trusted for this check.
 */
function requireSelfOrAdmin(event, targetUsername) {
  const { username, isAdmin } = getCallerIdentity(event);
  if (isAdmin) {
    return null;
  }
  if (!username) {
    return forbidden('Access denied.');
  }
  if (username !== targetUsername) {
    return forbidden('Access denied. You can only modify your own account.');
  }
  return null;
}

/** Group names from a custom:groups value: a JSON array or a comma-separated list. */
function parseGroupList(value) {
  if (Array.isArray(value)) return value.map(g => String(g).trim()).filter(Boolean);
  if (typeof value !== 'string' || !value) return [];
  try {
    const parsed = JSON.parse(value);
    return (Array.isArray(parsed) ? parsed : [parsed]).map(g => String(g).trim()).filter(Boolean);
  } catch (e) {
    return value.replace(/^\[|\]$/g, '').split(',').map(g => g.trim()).filter(Boolean);
  }
}

/**
 * Whether a Cognito user is an administrator, decided the way the JWT
 * authorizer decides it from the token's cognito:groups: membership of an
 * admin group (adminGroupConfig, comma-separated, e.g. /Auth/AdminGroupName)
 * in the user pool (poolGroups, from AdminListGroupsForUser), or, for a
 * federated user, in the groups their identity provider maps to
 * custom:groups, which the pre-token-generation trigger adds to
 * cognito:groups. A user is federated when Cognito has set their identities
 * attribute. custom:isAdmin and a native user's custom:groups are not used.
 *
 * attributes: the user's attributes as a { Name: Value } object.
 */
function isCognitoAdmin(attributes, poolGroups, adminGroupConfig) {
  const adminGroups = String(adminGroupConfig || 'MRM-Admins').split(',')
    .map(g => g.trim().toLowerCase()).filter(Boolean);
  const attrs = attributes || {};
  const federated = typeof attrs.identities === 'string' && attrs.identities.length > 0;
  const groups = [...(poolGroups || []), ...(federated ? parseGroupList(attrs['custom:groups']) : [])];
  return groups.some(g => adminGroups.includes(String(g).toLowerCase()));
}

module.exports = {
  getCallerIdentity,
  isCognitoAdmin,
  assigneeIds,
  isAssignee,
  requireAdmin,
  requireSelfOrAdmin,
  forbidden,
  unauthorized
};
