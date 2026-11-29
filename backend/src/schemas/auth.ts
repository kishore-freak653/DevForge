import { z } from "zod";

export const registerSchema = z.object({
  name: z.string("Name is required").trim().min(1, "Name must be 1 to 100 characters").max(100, "Name must be 1 to 100 characters"),
  email: z.string("Email is required").trim().min(1, "Email is required").max(254, "Email must be at most 254 characters"),
  password: z.string("Password is required").min(8, "Password must be 8 to 128 characters").max(128, "Password must be 8 to 128 characters"),
});

/**
 * Login: email/password required strings within the register limits (length checked before trimming the
 * email, as before). The old controller answered 401 (not 400) for non-string/overlong values; to keep
 * that, safeParse in the controller and throw unauthorized("Invalid email or password") on failure.
 */
export const loginSchema = z.object({
  email: z.string("Email is required").min(1, "Email is required").max(254, "Invalid email or password").trim(),
  password: z.string("Password is required").min(1, "Password is required").max(128, "Invalid email or password"),
});

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
