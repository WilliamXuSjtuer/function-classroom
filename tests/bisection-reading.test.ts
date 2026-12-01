import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../server/app.js";
import type { Lesson } from "../shared/types.js";
import { fixture } from "./helpers.js";

test("二分法阅读例题仅补入一次，保留两道课堂题、教师笔记及已有课堂快照", async (t) => {
  const f = await fixture();
  t.after(f.close);
  const lessons = async (): Promise<Lesson[]> =>
    (await f.request("GET", "/bootstrap", undefined, f.teacher)).lessons;
  const initial = await lessons();
  const index = initial.findIndex((l) => l.id === "bisection");
  const lesson = initial[index];
  const example = lesson.material.match(
    /\n\n### 阅读小例题[\s\S]*?(?=\n\n### 试着讲给同学听)/,
  )?.[0];
  assert.ok(example);
  assert.ok(lesson.material.includes("取舍结果相容。" + example));
  assert.deepEqual(
    lesson.exercises.map((e) => e.id),
    ["bisection-01", "bisection-02"],
  );

  const note = "本班阅读提示\n\n";
  const old = {
    ...lesson,
    material: note + lesson.material.replace(example, ""),
    status: "published",
  };
  f.store.run(
    "UPDATE lessons SET content=? WHERE id=?",
    JSON.stringify(old),
    lesson.id,
  );
  f.store.run(
    "DELETE FROM lesson_updates WHERE id=?",
    "bisection-rounding-example",
  );
  const classroom = await f.classroom(1);
  const previous = await f.open(classroom.id, index);
  const restart = async () => (await createApp(f.config)).store.close();
  await restart();
  const updated = (await lessons())[index];
  assert.equal(updated.material, note + lesson.material);
  assert.equal(updated.status, "draft");
  assert.equal(updated.revision, lesson.revision! + 1);
  assert.deepEqual(updated.exercises, lesson.exercises);
  const view = (id: string) =>
    f.request("GET", `/sessions/${id}`, undefined, classroom.cookies[0]);
  assert.equal((await view(previous.id)).lesson.material, old.material);
  await f.control(previous.id, "end");
  const current = await f.open(classroom.id, index);
  assert.equal((await view(current.id)).lesson.material, updated.material);
  const published = (await lessons())[index];
  await f.request(
    "PUT",
    `/lessons/${lesson.id}`,
    {
      lesson: { ...published, material: old.material },
      revision: published.revision,
    },
    f.teacher,
  );
  await restart();
  assert.equal((await lessons())[index].material, old.material);
});
