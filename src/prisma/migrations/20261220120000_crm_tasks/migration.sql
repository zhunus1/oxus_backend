-- CreateEnum
CREATE TYPE "CrmTaskStatus" AS ENUM ('OPEN', 'IN_PROGRESS', 'IN_REVIEW', 'DONE', 'FAILED');

-- CreateEnum
CREATE TYPE "CrmTaskPriority" AS ENUM ('URGENT', 'HIGH', 'NORMAL', 'LOW');

-- CreateTable
CREATE TABLE "CrmTask" (
    "id" SERIAL NOT NULL,
    "creatorId" INTEGER NOT NULL,
    "parentId" INTEGER,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "status" "CrmTaskStatus" NOT NULL DEFAULT 'OPEN',
    "priority" "CrmTaskPriority",
    "startDate" DATE,
    "startMinute" INTEGER,
    "dueDate" DATE,
    "dueMinute" INTEGER,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "requestId" UUID,
    "requestHash" TEXT,

    CONSTRAINT "CrmTask_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CrmTaskAssignee" (
    "taskId" INTEGER NOT NULL,
    "userId" INTEGER NOT NULL,

    CONSTRAINT "CrmTaskAssignee_pkey" PRIMARY KEY ("taskId","userId")
);

-- CreateTable
CREATE TABLE "CrmTaskChecklist" (
    "id" SERIAL NOT NULL,
    "title" TEXT NOT NULL,
    "taskId" INTEGER NOT NULL,

    CONSTRAINT "CrmTaskChecklist_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CrmTaskItem" (
    "id" SERIAL NOT NULL,
    "checklistId" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "assigneeId" INTEGER,
    "done" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "CrmTaskItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CrmTaskComment" (
    "id" SERIAL NOT NULL,
    "taskId" INTEGER NOT NULL,
    "authorId" INTEGER NOT NULL,
    "requestId" UUID NOT NULL,
    "requestHash" TEXT NOT NULL,
    "content" JSONB NOT NULL,
    "giphyId" TEXT,
    "parentId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CrmTaskComment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CrmTaskReaction" (
    "commentId" INTEGER NOT NULL,
    "userId" INTEGER NOT NULL,
    "emoji" TEXT NOT NULL,

    CONSTRAINT "CrmTaskReaction_pkey" PRIMARY KEY ("commentId","userId")
);

-- CreateTable
CREATE TABLE "CrmTaskFile" (
    "id" UUID NOT NULL,
    "uploaderId" INTEGER NOT NULL,
    "requestId" UUID NOT NULL,
    "requestHash" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "mime" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "state" TEXT NOT NULL,
    "context" TEXT NOT NULL,
    "intendedTaskId" INTEGER,
    "taskId" INTEGER,
    "commentId" INTEGER,
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CrmTaskFile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CrmTaskNotice" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "taskId" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "commentId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CrmTaskNotice_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CrmTask_parentId_status_id_idx" ON "CrmTask"("parentId", "status", "id");

-- CreateIndex
CREATE UNIQUE INDEX "CrmTask_creatorId_requestId_key" ON "CrmTask"("creatorId", "requestId");

-- CreateIndex
CREATE INDEX "CrmTaskChecklist_taskId_id_idx" ON "CrmTaskChecklist"("taskId", "id");

-- CreateIndex
CREATE INDEX "CrmTaskItem_checklistId_id_idx" ON "CrmTaskItem"("checklistId", "id");

-- CreateIndex
CREATE INDEX "CrmTaskComment_taskId_parentId_createdAt_id_idx" ON "CrmTaskComment"("taskId", "parentId", "createdAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "CrmTaskComment_taskId_id_key" ON "CrmTaskComment"("taskId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "CrmTaskComment_authorId_requestId_key" ON "CrmTaskComment"("authorId", "requestId");

-- CreateIndex
CREATE INDEX "CrmTaskFile_state_expiresAt_idx" ON "CrmTaskFile"("state", "expiresAt");

-- CreateIndex
CREATE INDEX "CrmTaskFile_taskId_id_idx" ON "CrmTaskFile"("taskId", "id");

-- CreateIndex
CREATE INDEX "CrmTaskFile_commentId_idx" ON "CrmTaskFile"("commentId");

-- CreateIndex
CREATE UNIQUE INDEX "CrmTaskFile_uploaderId_requestId_key" ON "CrmTaskFile"("uploaderId", "requestId");

-- CreateIndex
CREATE INDEX "CrmTaskNotice_userId_id_idx" ON "CrmTaskNotice"("userId", "id");

-- AddForeignKey
ALTER TABLE "CrmTask" ADD CONSTRAINT "CrmTask_creatorId_fkey" FOREIGN KEY ("creatorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CrmTask" ADD CONSTRAINT "CrmTask_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "CrmTask"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CrmTaskAssignee" ADD CONSTRAINT "CrmTaskAssignee_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "CrmTask"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CrmTaskAssignee" ADD CONSTRAINT "CrmTaskAssignee_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CrmTaskChecklist" ADD CONSTRAINT "CrmTaskChecklist_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "CrmTask"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CrmTaskItem" ADD CONSTRAINT "CrmTaskItem_checklistId_fkey" FOREIGN KEY ("checklistId") REFERENCES "CrmTaskChecklist"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CrmTaskItem" ADD CONSTRAINT "CrmTaskItem_assigneeId_fkey" FOREIGN KEY ("assigneeId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CrmTaskComment" ADD CONSTRAINT "CrmTaskComment_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "CrmTask"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CrmTaskComment" ADD CONSTRAINT "CrmTaskComment_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CrmTaskComment" ADD CONSTRAINT "CrmTaskComment_taskId_parentId_fkey" FOREIGN KEY ("taskId", "parentId") REFERENCES "CrmTaskComment"("taskId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CrmTaskReaction" ADD CONSTRAINT "CrmTaskReaction_commentId_fkey" FOREIGN KEY ("commentId") REFERENCES "CrmTaskComment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CrmTaskReaction" ADD CONSTRAINT "CrmTaskReaction_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CrmTaskFile" ADD CONSTRAINT "CrmTaskFile_uploaderId_fkey" FOREIGN KEY ("uploaderId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CrmTaskFile" ADD CONSTRAINT "CrmTaskFile_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "CrmTask"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CrmTaskFile" ADD CONSTRAINT "CrmTaskFile_taskId_commentId_fkey" FOREIGN KEY ("taskId", "commentId") REFERENCES "CrmTaskComment"("taskId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CrmTaskNotice" ADD CONSTRAINT "CrmTaskNotice_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CrmTaskNotice" ADD CONSTRAINT "CrmTaskNotice_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "CrmTask"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CrmTask" ADD CHECK (length(trim(title)) > 0 AND ( "parentId" IS NULL OR "parentId" <> id )),
  ADD CHECK (("startMinute" IS NULL OR ("startDate" IS NOT NULL AND "startMinute" BETWEEN 0 AND 1439))
         AND ("dueMinute" IS NULL OR ("dueDate" IS NOT NULL AND "dueMinute" BETWEEN 0 AND 1439))
         AND ("startDate" < "dueDate" OR ("startDate" = "dueDate" AND ("startMinute" IS NULL OR "dueMinute" IS NULL OR "startMinute" <= "dueMinute"))));
ALTER TABLE "CrmTaskComment" ADD CHECK ("parentId" IS DISTINCT FROM id);
ALTER TABLE "CrmTaskFile" ADD CHECK (size > 0 AND context IN ('task','comment') AND
  ((state IN ('pending','ready','cleaning') AND "taskId" IS NULL AND "commentId" IS NULL AND "expiresAt" IS NOT NULL)
   OR (state = 'bound' AND "taskId" IS NOT NULL AND "expiresAt" IS NULL AND ((context = 'comment') = ("commentId" IS NOT NULL)))));
ALTER TABLE "CrmTaskNotice" ADD COLUMN "publishedAt" TIMESTAMP(3);
CREATE INDEX "CrmTaskNotice_pending" ON "CrmTaskNotice" (id) WHERE "publishedAt" IS NULL;
