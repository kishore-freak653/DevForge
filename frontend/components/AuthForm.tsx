"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { AlertCircle } from "lucide-react";
import { api } from "@/lib/api";
import { getFormErrors } from "@/lib/errors";
import { Button } from "./ui/Button";
import { Input } from "./ui/Input";

type Mode = "login" | "register";
type Errors = Partial<Record<"name" | "email" | "password", string>>;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function validate(mode: Mode, v: { name: string; email: string; password: string }): Errors {
  const e: Errors = {};
  if (mode === "register" && !v.name.trim()) e.name = "Name is required";
  if (!v.email.trim()) e.email = "Email is required";
  else if (!EMAIL_RE.test(v.email.trim())) e.email = "Enter a valid email address";
  if (!v.password) e.password = "Password is required";
  else if (mode === "register" && (v.password.length < 8 || v.password.length > 128))
    e.password = "Password must be 8–128 characters";
  return e;
}

function safeNext(next: string | null): string {
  if (next && next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/login") && !next.startsWith("/register"))
    return next;
  return "/dashboard";
}

export function AuthForm({ mode }: { mode: Mode }) {
  const router = useRouter();
  const params = useSearchParams();
  const [values, setValues] = useState({ name: "", email: "", password: "" });
  const [errors, setErrors] = useState<Errors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const set = (k: keyof typeof values) => (e: React.ChangeEvent<HTMLInputElement>) => {
    setValues((v) => ({ ...v, [k]: e.target.value }));
    if (errors[k]) setErrors((er) => ({ ...er, [k]: undefined }));
  };

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const errs = validate(mode, values);
    setErrors(errs);
    setFormError(null);
    if (Object.keys(errs).length) return;
    setSubmitting(true);
    try {
      const email = values.email.trim();
      if (mode === "register") {
        await api.post("/auth/register", { name: values.name.trim(), email, password: values.password });
        // Some backends don't set a session on register — log in to be sure.
        try {
          await api.get("/auth/me");
        } catch {
          await api.post("/auth/login", { email, password: values.password });
        }
      } else {
        await api.post("/auth/login", { email, password: values.password });
      }
      router.replace(safeNext(params.get("next")));
    } catch (err) {
      const { fieldErrors, message } = getFormErrors(
        err,
        mode === "register" ? (["name", "email", "password"] as const) : (["email", "password"] as const),
        {},
        mode === "login" ? "Invalid email or password" : "Unable to create account",
      );
      setErrors(fieldErrors);
      setFormError(message);
      setSubmitting(false);
    }
  }

  const isLogin = mode === "login";

  return (
    <div className="w-full max-w-sm">
      <div className="mb-6 text-center">
        <h1 className="text-2xl font-semibold tracking-tight">{isLogin ? "Welcome back" : "Create your account"}</h1>
        <p className="mt-1.5 text-sm text-zinc-500 dark:text-zinc-400">
          {isLogin ? "Log in to manage your deployments." : "Start shipping services in minutes."}
        </p>
      </div>
      <div className="rounded-2xl border border-zinc-200/80 bg-white p-6 shadow-xl shadow-zinc-900/5 dark:border-zinc-800 dark:bg-zinc-900/70 dark:shadow-black/20">
        <form onSubmit={onSubmit} noValidate className="space-y-4">
          {formError && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{formError}</span>
            </div>
          )}
          {!isLogin && (
            <Input
              label="Name"
              autoComplete="name"
              value={values.name}
              onChange={set("name")}
              error={errors.name}
              placeholder="Ada Lovelace"
            />
          )}
          <Input
            label="Email"
            type="email"
            autoComplete="email"
            value={values.email}
            onChange={set("email")}
            error={errors.email}
            placeholder="you@company.com"
          />
          <Input
            label="Password"
            type="password"
            autoComplete={isLogin ? "current-password" : "new-password"}
            value={values.password}
            onChange={set("password")}
            error={errors.password}
            hint={!isLogin ? "8–128 characters" : undefined}
            placeholder="••••••••"
          />
          <Button type="submit" className="w-full" loading={submitting}>
            {isLogin ? "Log in" : "Create account"}
          </Button>
        </form>
      </div>
      <p className="mt-6 text-center text-sm text-zinc-500 dark:text-zinc-400">
        {isLogin ? "Don't have an account? " : "Already have an account? "}
        <Link
          href={isLogin ? "/register" : "/login"}
          className="font-medium text-indigo-600 hover:underline dark:text-indigo-400"
        >
          {isLogin ? "Sign up" : "Log in"}
        </Link>
      </p>
    </div>
  );
}
