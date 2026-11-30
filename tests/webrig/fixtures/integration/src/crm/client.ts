import jsforce from "jsforce";

export function crmConnection(instanceUrl: string, accessToken: string) {
  return new jsforce.Connection({ instanceUrl, accessToken });
}
