// Keeps the signed-in session across page reloads.
export function rememberSession(accessToken: string): void {
  sessionStorage.setItem("session", accessToken);
}
