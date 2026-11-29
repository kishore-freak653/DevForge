-- AlterTable
ALTER TABLE "Project" ADD COLUMN "autoDeploy" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "webhookSecret" TEXT,
ADD COLUMN "githubWebhookId" TEXT;

-- AlterTable
ALTER TABLE "Environment" ADD COLUMN "autoDeploy" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Service" ADD COLUMN "healthCheckPath" TEXT NOT NULL DEFAULT '/',
ADD COLUMN "sourceType" TEXT NOT NULL DEFAULT 'IMAGE',
ADD COLUMN "dockerfilePath" TEXT NOT NULL DEFAULT 'Dockerfile',
ADD COLUMN "buildContext" TEXT NOT NULL DEFAULT '.',
ADD COLUMN "domain" TEXT;

-- AlterTable
ALTER TABLE "Deployment" ADD COLUMN "trigger" TEXT NOT NULL DEFAULT 'MANUAL',
ADD COLUMN "commitSha" TEXT,
ADD COLUMN "commitMessage" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Service_domain_key" ON "Service"("domain");
