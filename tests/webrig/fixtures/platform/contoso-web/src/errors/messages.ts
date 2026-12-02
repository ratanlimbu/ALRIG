// The text shown for each error code the API returns.
export const errorMessages = {
  CUSTOMER_NOT_FOUND: "The customer was not found.",
  INTERNAL: "Something went wrong. Try again later.",
};

export function errorText(code: string): string {
  return errorMessages[code as keyof typeof errorMessages] ?? errorMessages.INTERNAL;
}
