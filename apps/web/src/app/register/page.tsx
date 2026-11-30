import { Suspense } from "react";
import { AuthForm } from "@/components/auth-form";
import { LoadingState } from "@/components/feedback";
import { ServerWakeNotice } from "@/components/server-wake-notice";

export const metadata = { title: "Create account" };

export default function RegisterPage() {
  return (
    <Suspense fallback={<LoadingState />}>
      <div className="mx-auto max-w-md px-6 pt-6">
        <ServerWakeNotice />
      </div>
      <AuthForm register />
    </Suspense>
  );
}
