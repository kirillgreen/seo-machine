// Search Console 403 bodies in the shape Google's APIs return them (google.rpc
// Status with the legacy `errors` list), so the tests never call Google.

// ADC user credentials with no quota project: Google names the quota project.
export const QUOTA_PROJECT_403 = {
  error: {
    code: 403,
    message: 'Your application is authenticating by using local Application Default Credentials. The searchconsole.googleapis.com API requires a quota project, which is not set by default. To learn how to set your quota project, see https://cloud.google.com/docs/authentication/adc-troubleshooting/user-creds .',
    errors: [{
      message: 'Your application is authenticating by using local Application Default Credentials. The searchconsole.googleapis.com API requires a quota project, which is not set by default. To learn how to set your quota project, see https://cloud.google.com/docs/authentication/adc-troubleshooting/user-creds .',
      domain: 'usageLimits',
      reason: 'accessNotConfigured',
      extendedHelp: 'https://console.developers.google.com',
    }],
    status: 'PERMISSION_DENIED',
    details: [{
      '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
      reason: 'SERVICE_DISABLED',
      domain: 'googleapis.com',
      metadata: { consumer: 'projects/764086051850', service: 'searchconsole.googleapis.com' },
    }],
  },
};

// A quota project is set, but the Search Console API is off in it.
export const API_DISABLED_403 = {
  error: {
    code: 403,
    message: 'Google Search Console API has not been used in project 123456789012 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/searchconsole.googleapis.com/overview?project=123456789012 then retry. If you enabled this API recently, wait a few minutes for the action to propagate to our systems and retry.',
    status: 'PERMISSION_DENIED',
    details: [{
      '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
      reason: 'SERVICE_DISABLED',
      domain: 'googleapis.com',
      metadata: { consumer: 'projects/123456789012', service: 'searchconsole.googleapis.com' },
    }],
  },
};

// The signed-in account is not a user of the property.
export const NO_ACCESS_403 = {
  error: {
    code: 403,
    message: "User does not have sufficient permission for site 'sc-domain:example.com'. See also: https://support.google.com/webmasters/answer/2451999.",
    errors: [{
      message: "User does not have sufficient permission for site 'sc-domain:example.com'. See also: https://support.google.com/webmasters/answer/2451999.",
      domain: 'global',
      reason: 'forbidden',
    }],
    status: 'PERMISSION_DENIED',
  },
};

// A rate limit that Google words with «quota» but that no quota project fixes.
export const RATE_LIMIT_403 = {
  error: {
    code: 403,
    message: "Quota exceeded for quota metric 'Queries' and limit 'Queries per minute per user' of service 'searchconsole.googleapis.com'.",
    errors: [{ message: 'Quota exceeded', domain: 'usageLimits', reason: 'rateLimitExceeded' }],
    status: 'PERMISSION_DENIED',
  },
};

// URL Inspection for an address outside the property: a 403 about one page.
export const INSPECT_OUTSIDE_PROPERTY_403 = {
  error: {
    code: 403,
    message: 'You do not own this site, or the inspected URL is not part of this property.',
    status: 'PERMISSION_DENIED',
  },
};
