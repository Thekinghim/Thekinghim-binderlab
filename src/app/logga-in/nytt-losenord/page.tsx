import type { Metadata } from "next";

import { AuthFrame } from "../auth-frame";
import { NewPasswordForm } from "./new-password-form";

export const metadata: Metadata = {
  title: "Nytt lösenord",
  // Inte i sökmotorer (robots.txt stänger också allt).
  robots: { index: false, follow: false },
};

/**
 * Landningssidan för "Glömt lösenord?"-länken. Supabases standardmall lämnar
 * sessionen i fragmentet; formuläret skickar den tillsammans med det nya
 * lösenordet (setPasswordFromLinkFlow).
 */
export default function NewPasswordPage() {
  return (
    <AuthFrame title="Nytt lösenord">
      <NewPasswordForm />
    </AuthFrame>
  );
}
