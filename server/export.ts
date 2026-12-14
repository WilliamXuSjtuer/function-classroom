import ExcelJS from "exceljs";
import archiver from "archiver";
import path from "node:path";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setImmediate as yieldToRequests } from "node:timers/promises";
import { once } from "node:events";
import type { Response } from "express";
import type { Store } from "./db.js";
import type { ClassroomService } from "./classroom.js";
import { exerciseSupport } from "./exercise-support.js";
import type {
  Classroom,
  Evaluation,
  Lesson,
  Message,
  Submission,
} from "../shared/types.js";

const headers = [
  [
    "学号",
    "姓名",
    "班级",
    "课堂编号",
    "原课堂编号",
    "活动类型",
    "课时",
    "知识点检查项",
    "阶段",
    "例题编号",
    "消息编号",
    "回复消息编号",
    "时间（UTC）",
    "角色",
    "原始内容",
    "学生判断",
    "处理状态",
    "错误信息",
    "图片附件",
    "提交类型",
    "是否例题首次达标后提交",
  ],
  [
    "学号",
    "姓名",
    "班级",
    "课堂编号",
    "原课堂编号",
    "活动类型",
    "课时",
    "讲解状态",
    "待补",
    "例题编号",
    "首次判断",
    "首次判断是否正确",
    "提交次数",
    "提示次数",
    "任务状态",
    "讲解追问次数",
    "讲解明确纠错次数",
    "讲解补充说明次数",
    "讲解评价状态",
    "本题评价状态",
    "有效作答次数（首次达标前）",
    "澄清问题次数",
    "表态及收尾次数",
    "首次达标后提交次数",
    "首次达标时间（UTC）",
    "首次达标消息编号",
    "新统计开始时间（UTC）",
    "未分类历史提交次数",
    "首次达标前引导提问次数",
    "首次达标前是否已发送完整参考答案",
  ],
  [
    "学号",
    "姓名",
    "课堂编号",
    "消息编号",
    "检查项",
    "是否满足",
    "证据消息编号",
    "证据类型",
    "原话或图像观察",
    "理由是否充分",
    "是否修正",
    "评价说明",
    "评价来源",
    "模型",
    "提示词版本",
    "响应时阶段是否已切换",
    "检查项名称",
    "审核标准",
    "判断理由证据",
    "修正证据",
    "是否需复核",
    "证据核验说明",
    "模型请求次数",
    "反馈类型",
    "本次例题是否通过",
    "评价完成时间（UTC）",
    "是否跳过学习评价",
  ],
  ["课堂编号", "时间（UTC）", "操作者编号", "事件", "详情"],
  [
    "学号",
    "姓名",
    "课堂编号",
    "消息编号",
    "检查项",
    "子项编号",
    "子项标准",
    "子项状态",
    "证据消息编号",
    "证据类型",
    "学生原话或图像观察",
    "提示词版本",
    "响应时阶段是否已切换",
  ],
];

type ExportClass = Pick<Classroom, "id" | "name">;
interface Session {
  id: string;
  parent_id: string | null;
  mode: string;
  snapshot: string;
}

function students(store: Store, id: string) {
  return store.iterate<{ userId: string; username: string; name: string }>(
    "SELECT p.user_id AS userId,u.username,u.name FROM participants p JOIN users u ON u.id=p.user_id WHERE p.session_id=? ORDER BY u.username",
    id,
  );
}

function* conversationRows(
  store: Store,
  s: Session,
  lesson: Lesson,
  classroom: ExportClass,
  images: Set<string>,
) {
  const mode = s.mode === "makeup" ? "补做" : "正式课堂";
  const files = new Map<string, string[]>();
  for (const a of store.iterate(
    "SELECT message_id,path FROM attachments WHERE session_id=? AND message_id IS NOT NULL",
    s.id,
  )) {
    const list = files.get(a.message_id) ?? [];
    list.push(`images/${a.path}`);
    files.set(a.message_id, list);
  }
  const checklist = lesson.checklist.map((c) => c.label).join("；");
  for (const p of students(store, s.id)) {
    for (const m of store.iterate(
      "SELECT id,stage,exercise_index,reply_to,created_at,role,body,judgment,status,error,submission FROM messages WHERE session_id=? AND user_id=? ORDER BY created_at,rowid",
      s.id,
      p.userId,
    )) {
      const submission: Submission | undefined = m.submission
        ? JSON.parse(m.submission)
        : undefined;
      const paths = files.get(m.id) || [];
      for (const file of paths) images.add(file);
      yield [
        p.username,
        p.name,
        classroom.name,
        s.id,
        s.parent_id,
        mode,
        lesson.title,
        checklist,
        m.stage,
        lesson.exercises[m.exercise_index]?.id,
        m.id,
        m.reply_to,
        m.created_at,
        m.role,
        m.body,
        m.judgment === null ? "" : m.judgment ? "正确" : "错误",
        m.status,
        m.error,
        paths.join("\n"),
        submission
          ? { answer: "作答", clarification: "澄清", social: "表态或收尾" }[
              submission.kind
            ]
          : "",
        submission?.afterAchievement === undefined
          ? ""
          : submission.afterAchievement
            ? "是"
            : "否",
      ];
    }
  }
}

function* performanceRows(
  service: ClassroomService,
  s: Session,
  lesson: Lesson,
  classroom: ExportClass,
) {
  const mode = s.mode === "makeup" ? "补做" : "正式课堂";
  for (const p of service.participants(s.id)) {
    let messages: Message[] | undefined;
    for (const [index, ex] of lesson.exercises.entries()) {
      const j = p.judgments[ex.id];
      const support = j?.firstAchievedMessageId
        ? exerciseSupport(
            (messages ??= service.messages(s.id, p.userId)),
            ex,
            index,
          ).get(j.firstAchievedMessageId)
        : undefined;
      yield [
        p.username,
        p.name,
        classroom.name,
        s.id,
        s.parent_id,
        mode,
        lesson.title,
        p.explainStatus,
        p.pending ? "是" : "否",
        ex.id,
        j?.firstJudgment === undefined ? "" : j.firstJudgment ? "正确" : "错误",
        j?.firstCorrect === undefined ? "" : j.firstCorrect ? "是" : "否",
        j?.attempts || 0,
        j?.hints || 0,
        j?.status || "not_started",
        p.explainHints,
        p.explainCorrections,
        p.explainSupplements || 0,
        p.explainEvaluationStatus || "not_submitted",
        j?.evaluationStatus || "not_submitted",
        j?.answerAttempts ?? "",
        j?.clarificationMessages ?? "",
        j?.socialMessages ?? "",
        j?.postAchievementMessages ?? "",
        j?.firstAchievedAt ?? "",
        j?.firstAchievedMessageId ?? "",
        j?.statisticsStartedAt ?? "",
        j?.legacyAttempts ?? j?.attempts ?? "",
        support?.known ? support.hints : "",
        support?.referenceShown ? "是" : support?.known ? "否" : "",
      ];
    }
  }
}

function* evaluationRows(
  store: Store,
  s: Session,
  lesson: Lesson,
  detail: boolean,
) {
  for (const p of students(store, s.id)) {
    for (const m of store.iterate(
      "SELECT id,evaluation FROM messages WHERE session_id=? AND user_id=? AND evaluation IS NOT NULL ORDER BY created_at,rowid",
      s.id,
      p.userId,
    )) {
      const e: Evaluation = JSON.parse(m.evaluation);
      if (!detail) {
        for (const check of e.checks.length
          ? e.checks
          : [{ id: "", met: false, evidenceMessageId: null, quote: "" }])
          yield [
            p.username,
            p.name,
            s.id,
            m.id,
            check.id,
            e.evaluationSkipped ? "" : check.met ? "是" : "否",
            check.evidenceMessageId,
            check.evidenceKind || "text",
            check.quote,
            e.evaluationSkipped ? "" : e.reasoningAccepted ? "是" : "否",
            e.evaluationSkipped ? "" : e.corrected ? "是" : "否",
            e.note,
            e.source,
            e.model,
            e.promptVersion,
            e.phaseStale ? "是" : "否",
            lesson.checklist.find((c) => c.id === check.id)?.label || "",
            lesson.checklist.find((c) => c.id === check.id)?.criterion || "",
            JSON.stringify(e.reasoningEvidence || []),
            JSON.stringify(e.correctionEvidence || []),
            e.reviewRequired ? "是" : "否",
            (e.validationWarnings || []).join("\n"),
            e.modelAttempts ?? "",
            e.interaction?.kind || "",
            e.taskPassed === undefined ? "" : e.taskPassed ? "是" : "否",
            e.evaluatedAt || "",
            e.evaluationSkipped ? "是" : "否",
          ];
      } else {
        for (const check of e.checks)
          for (const part of check.parts || [])
            for (const ref of part.evidence.length ? part.evidence : [null])
              yield [
                p.username,
                p.name,
                s.id,
                m.id,
                check.id,
                part.id,
                part.label,
                {
                  met: "已满足",
                  missing: "待补充",
                  incorrect: "需修正",
                  unverified: "待复核",
                }[part.status],
                ref?.messageId || "",
                ref?.kind || "",
                ref?.quote || "",
                e.promptVersion,
                e.phaseStale ? "是" : "否",
              ];
      }
    }
  }
}

function* eventRows(store: Store, s: Session) {
  for (const e of store.iterate(
    "SELECT * FROM events WHERE session_id=? ORDER BY created_at",
    s.id,
  ))
    yield [s.id, e.created_at, e.actor_id, e.kind, e.details];
}

async function writeWorkbook(
  service: ClassroomService,
  classroom: ExportClass,
  output: PassThrough,
  signal: AbortSignal,
) {
  const { store } = service;
  const images = new Set<string>();
  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
    stream: output,
    useStyles: true,
    useSharedStrings: false,
    zip: { zlib: { level: 1 } },
  });
  workbook.creator = "知己 · 函数课堂";
  // ExcelJS compresses sheets in order. Interleaving them queues the later
  // worksheets in memory even if individual rows have already been committed.
  const sheets: [
    string,
    (s: Session, lesson: Lesson) => Iterable<unknown[]>,
  ][] = [
    ["原始对话", (s, l) => conversationRows(store, s, l, classroom, images)],
    ["任务表现", (s, l) => performanceRows(service, s, l, classroom)],
    ["评价依据", (s, l) => evaluationRows(store, s, l, false)],
    ["课堂事件", (s) => eventRows(store, s)],
    ["细项证据", (s, l) => evaluationRows(store, s, l, true)],
  ];
  for (const [index, [name, rows]] of sheets.entries()) {
    const sheet = workbook.addWorksheet(name, {
      views: [{ state: "frozen", ySplit: 1 }],
    });
    const header = sheet.addRow(headers[index]);
    header.font = { bold: true, color: { argb: "FFFFFFFF" } };
    header.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FF246B61" },
    };
    sheet.columns.forEach((c, i) => {
      c.width = i === 0 ? 20 : 24;
      c.numFmt = "@";
    });
    sheet.autoFilter = {
      from: "A1",
      to: { row: 1, column: headers[index].length },
    };
    header.commit();
    for (const s of store.iterate<Session>(
      "SELECT id,parent_id,mode,snapshot FROM sessions WHERE class_id=? ORDER BY created_at",
      classroom.id,
    )) {
      let count = 0;
      for (const data of rows(s, JSON.parse(s.snapshot))) {
        const row = sheet.addRow(data);
        row.alignment = { vertical: "top", wrapText: true };
        row.height = 35;
        row.commit();
        if (++count % 64 === 0) {
          await yieldToRequests();
          signal.throwIfAborted();
          if (output.writableNeedDrain) await once(output, "drain", { signal });
        }
      }
      await yieldToRequests();
      signal.throwIfAborted();
    }
    sheet.commit();
  }
  await workbook.commit();
  return images;
}

export async function exportClass(
  service: ClassroomService,
  classroom: ExportClass,
  res: Response,
) {
  res.attachment(
    `classroom-${classroom.id}-${new Date().toISOString().slice(0, 10)}.zip`,
  );
  res.set("X-Accel-Buffering", "no");
  // A stalled download must not keep the snapshot and the only export slot.
  res.setTimeout(120_000, () => res.destroy());
  const archive = archiver("zip", { store: true });
  const output = new PassThrough();
  const controller = new AbortController();
  archive.on("warning", (error) => archive.destroy(error));
  const transfer = pipeline(archive, res);
  // The HTTP connection can close before SQLite opens the snapshot, or
  // while the writer is paused waiting for the downstream buffer to drain.
  transfer.catch((error) => controller.abort(error));
  try {
    archive.append(
      "原始对话、任务表现、评价依据、细项证据与课堂事件保存在 Excel 中。images 目录中的文件与“图片附件”列对应。时间采用 UTC。模型评价需结合原始记录复核；前后测成绩在系统外管理。\n评价状态：not_submitted=尚未提交，processing=评价中，evaluated=已评价，failed=系统未能评价，review=证据待教师复核。系统失败、待复核和任务待补均不能直接解释为学生未掌握。讲解补充说明与明确纠错分别计数。历史评价保留原提示词版本，不用新版规则改写旧记录。\n提交次数保留所有提交；有效作答次数仅统计新版记录中首次达标前的作答，排除识别出的澄清、表态和收尾，不代表答案正确或评价成功。图片按作答处理；自动重试不新增次数。首次达标后提交次数包含达标后的所有交流，与澄清、表态次数可能重叠。首次达标时间为有效评价完成时间。新统计仅从“新统计开始时间”起累计，旧数据不补填：空白表示未记录，未分类历史提交次数单列。首次达标前的引导提问及完整参考答案按同一学生、同一题的已发送反馈计算。完整参考答案指系统提供的完整参考解答，未记录展示并不等于独立完成；不含学生查看小知试做、口头帮助或模型自由回复中透露的线索。未达标或历史信息不足时相应栏留空。提交类型采用保守规则识别，未识别内容按作答处理，研究时请结合原话复核。\n",
      { name: "说明.txt" },
    );

    archive.append(output, { name: "课堂过程记录.xlsx" });
    const images = await service.withReadSnapshot((reader) =>
      Promise.race([
        writeWorkbook(reader, classroom, output, controller.signal),
        transfer,
      ]),
    );
    if (!images) return;
    for (const file of images)
      archive.file(
        path.join(service.store.dir, "uploads", path.basename(file)),
        { name: file },
      );
    await Promise.all([archive.finalize(), transfer]);
  } catch (error) {
    if (!res.destroyed) res.destroy();
    if ((error as NodeJS.ErrnoException).code !== "ERR_STREAM_PREMATURE_CLOSE")
      console.error("导出失败", error);
  } finally {
    controller.abort();
    output.destroy();
    if (!res.writableFinished) archive.abort();
  }
}
