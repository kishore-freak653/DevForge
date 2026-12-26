import "dotenv/config";
import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import { prisma } from "./lib/prisma.js";
import authRouter from "./routes/authRoutes.js";
import projectRouter from "./routes/projectRoutes.js";
import legacyProjectRouter from "./routes/legacyProjectRoutes.js";
import deploymentRouter from "./routes/deploymentRoutes.js";
import githubRouter from "./routes/githubRoutes.js";
import auditRouter from "./routes/auditRoutes.js";
import webhookRouter, { webhookPublicRouter } from "./routes/webhookRoutes.js";
import { securityHeaders, parseTrustProxy } from "./middleware/security.js";
import { csrfProtection, getAllowedOrigins } from "./middleware/csrf.js";
import { errorHandler, notFoundHandler } from "./middleware/errorHandler.js";

const app = express();

app.disable("x-powered-by");
// TRUST_PROXY: number of reverse-proxy hops in front of the app (e.g. 1 for Traefik),
// "false"/unset = trust none. Required for correct req.ip (rate limiting) and req.secure.
app.set("trust proxy", parseTrustProxy(process.env.TRUST_PROXY));

// CLIENT_ORIGIN (comma-separated) + http://localhost:3000 outside production.
const allowedOrigins = getAllowedOrigins();

app.use(securityHeaders());
app.use(cors({
  // No Origin (same-origin / non-browser) -> no CORS headers needed; otherwise exact match.
  origin(origin, callback) {
    callback(null, !origin || allowedOrigins.includes(origin));
  },
  credentials: true,
  methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
  optionsSuccessStatus: 204,
}));
// Origin/Referer + JSON content-type checks for unsafe methods. /webhooks/* is exempt (HMAC-verified).
app.use(csrfProtection({ allowedOrigins, exemptPaths: ["/webhooks/"] }));
// GitHub webhooks need the RAW body for HMAC verification, so mount before express.json().
app.use("/webhooks", express.raw({ type: "application/json", limit: "1mb" }), webhookPublicRouter);
app.use(express.json({ limit: "100kb" }));
app.use(cookieParser());

app.use("/auth", authRouter);

// v2 (API.md): plural resource paths.
app.use("/api/projects", projectRouter);
app.use("/api/projects", deploymentRouter);
app.use("/api/projects", webhookRouter);
app.use("/api/audit-logs", auditRouter);

// Deprecated singular alias: same routers (new response shapes) + the old project CRUD paths.
app.use("/api/project", (_req, res, next) => {
  res.set("Deprecation", "true");
  next();
});
app.use("/api/project", legacyProjectRouter);
app.use("/api/project", projectRouter);
app.use("/api/project", deploymentRouter);
app.use("/api/project", webhookRouter);

app.use("/api/github", githubRouter);

app.get("/health", async (_request, response) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    response.json({ status: "ok", database: "connected" });
  } catch (error) {
    console.error("Database health check failed", error);
    response.status(503).json({ status: "error", database: "disconnected" });
  }
});

app.use(notFoundHandler);
app.use(errorHandler);

export default app;
