import type { ErrType } from '../errorCode';

export enum OAuthErrEnum {
  invalidRequest = 'oauth_invalid_request',
  invalidClient = 'oauth_invalid_client',
  invalidRedirectUri = 'oauth_invalid_redirect_uri',
  invalidScope = 'oauth_invalid_scope',
  invalidGrant = 'oauth_invalid_grant',
  unsupportedGrantType = 'oauth_unsupported_grant_type',
  authorizationPending = 'oauth_authorization_pending',
  slowDown = 'oauth_slow_down',
  expiredToken = 'oauth_expired_token',
  accessDenied = 'oauth_access_denied',
  transportRequired = 'oauth_transport_required',
  methodNotAllowed = 'oauth_method_not_allowed'
}

const oauthErrorMeta: Record<
  OAuthErrEnum,
  { code: number; httpStatus: 400 | 403 | 405 | 429; message: string }
> = {
  [OAuthErrEnum.invalidRequest]: {
    code: 400,
    httpStatus: 400,
    message: 'Invalid OAuth request parameters'
  },
  [OAuthErrEnum.invalidClient]: {
    code: 400,
    httpStatus: 400,
    message: 'Unknown or unauthorized OAuth client'
  },
  [OAuthErrEnum.invalidRedirectUri]: {
    code: 400,
    httpStatus: 400,
    message: 'Invalid OAuth redirect_uri'
  },
  [OAuthErrEnum.invalidScope]: {
    code: 400,
    httpStatus: 400,
    message: 'Invalid or unsupported OAuth scope'
  },
  [OAuthErrEnum.invalidGrant]: {
    code: 400,
    httpStatus: 400,
    message: 'Invalid, expired, or already used OAuth grant'
  },
  [OAuthErrEnum.unsupportedGrantType]: {
    code: 400,
    httpStatus: 400,
    message: 'Unsupported OAuth grant_type'
  },
  [OAuthErrEnum.authorizationPending]: {
    code: 400,
    httpStatus: 400,
    message: 'Authorization pending'
  },
  [OAuthErrEnum.slowDown]: {
    code: 429,
    httpStatus: 429,
    message: 'Polling too frequently, slow down'
  },
  [OAuthErrEnum.expiredToken]: {
    code: 400,
    httpStatus: 400,
    message: 'OAuth device code or authorization code expired'
  },
  [OAuthErrEnum.accessDenied]: {
    code: 403,
    httpStatus: 403,
    message: 'OAuth authorization denied'
  },
  [OAuthErrEnum.transportRequired]: {
    code: 403,
    httpStatus: 403,
    message: 'Native header session transport is required for OAuth token exchange'
  },
  [OAuthErrEnum.methodNotAllowed]: {
    code: 405,
    httpStatus: 405,
    message: 'Method not allowed'
  }
};

export default Object.fromEntries(
  Object.values(OAuthErrEnum).map((statusText) => [
    statusText,
    {
      ...oauthErrorMeta[statusText],
      statusText,
      data: null
    }
  ])
) as ErrType<OAuthErrEnum>;
