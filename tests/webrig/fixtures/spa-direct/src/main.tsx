import { createRoot } from "react-dom/client";
import { PublicClientApplication } from "@azure/msal-browser";
import { MsalProvider } from "@azure/msal-react";

const msal = new PublicClientApplication({
  auth: {
    clientId: import.meta.env.VITE_ENTRA_CLIENT_ID ?? "",
    authority: `https://login.microsoftonline.com/${import.meta.env.VITE_ENTRA_TENANT_ID ?? ""}`,
  },
});

function App() {
  return <h1>Fabrikam orders</h1>;
}

createRoot(document.getElementById("root")!).render(
  <MsalProvider instance={msal}>
    <App />
  </MsalProvider>,
);
