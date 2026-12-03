// The text shown for each error code the API returns.
export function errorText(code: string): string {
  switch (code) {
    case "CUSTOMER_NOT_FOUND":
      return "The customer was not found.";
    case "INTERNAL":
    default:
      return "Something went wrong. Try again later.";
  }
}
