-- CreateTable
CREATE TABLE "analysis_runs" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "intent" TEXT,
    "fallback" TEXT,
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "steps" JSONB,
    "durationMs" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "analysis_runs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "analysis_runs_conversationId_idx" ON "analysis_runs"("conversationId");

-- CreateIndex
CREATE INDEX "analysis_runs_userId_idx" ON "analysis_runs"("userId");
