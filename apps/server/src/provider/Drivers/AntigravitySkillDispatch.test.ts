import { assert, describe, it } from "@effect/vitest";

import {
  planAntigravitySkillDispatch,
  type AntigravitySkillTarget,
} from "./AntigravitySkillDispatch.ts";

const makeSkills = (): ReadonlyMap<string, AntigravitySkillTarget> =>
  new Map([
    [
      "webterminal",
      {
        name: "webterminal",
        path: "/home/user/.agents/skills/webterminal/SKILL.md",
        enabled: true,
      },
    ],
    [
      "maintain-skills-cleanly",
      {
        name: "maintain-skills-cleanly",
        path: "/home/user/.agents/skills/maintain-skills-cleanly/SKILL.md",
        enabled: true,
      },
    ],
    [
      "disabled-one",
      {
        name: "disabled-one",
        path: "/home/user/.agents/skills/disabled-one/SKILL.md",
        enabled: false,
      },
    ],
  ]);

describe("planAntigravitySkillDispatch", () => {
  it("appends concise skill path references for one or more explicit $skill mentions without duplicating", () => {
    const result = planAntigravitySkillDispatch(
      "Use $webterminal to enter the pod, then check $maintain-skills-cleanly and $webterminal again.",
      makeSkills(),
    );
    assert.isDefined(result);
    assert.include(result.text, "Use $webterminal to enter the pod");
    assert.deepEqual(result.invokedPaths, [
      "/home/user/.agents/skills/webterminal/SKILL.md",
      "/home/user/.agents/skills/maintain-skills-cleanly/SKILL.md",
    ]);
    assert.include(result.text, "- webterminal: /home/user/.agents/skills/webterminal/SKILL.md");
    assert.include(
      result.text,
      "- maintain-skills-cleanly: /home/user/.agents/skills/maintain-skills-cleanly/SKILL.md",
    );
  });

  it("ignores unknown names, env vars, disabled skills, code blocks, native slash commands, and inline handoff history", () => {
    const skills = makeSkills();

    assert.isUndefined(
      planAntigravitySkillDispatch(
        "Check $HOME/cache and $unknown-skill and $disabled-one",
        skills,
      ),
    );
    assert.isUndefined(planAntigravitySkillDispatch("/webterminal run", skills));
    assert.isUndefined(
      planAntigravitySkillDispatch(
        "Do not run `$webterminal` or:\n```\n$maintain-skills-cleanly\n```",
        skills,
      ),
    );

    const handoffPrefix = "Earlier turn mentioned $webterminal.\n---\n";
    assert.isUndefined(
      planAntigravitySkillDispatch(`${handoffPrefix}Now inspect logs.`, skills, {
        mentionsFrom: handoffPrefix.length,
      }),
    );

    const afterHandoff = planAntigravitySkillDispatch(
      `${handoffPrefix}Now use $maintain-skills-cleanly.`,
      skills,
      { mentionsFrom: handoffPrefix.length },
    );
    assert.isDefined(afterHandoff);
    assert.deepEqual(afterHandoff.invokedPaths, [
      "/home/user/.agents/skills/maintain-skills-cleanly/SKILL.md",
    ]);

    assert.isUndefined(
      planAntigravitySkillDispatch("Run $webterminal", skills, {
        disabledSkills: ["webterminal"],
      }),
    );

    assert.isUndefined(
      planAntigravitySkillDispatch("Run $webterminal", skills, {
        disabledSkills: ["WebTerminal"],
      }),
    );
    assert.isUndefined(planAntigravitySkillDispatch("  ~~~sh\n$webterminal\n  ~~~", skills));
    const truncated = "Earlier example:\n```\n";
    assert.isDefined(
      planAntigravitySkillDispatch(truncated + "请用$webterminal", skills, {
        mentionsFrom: truncated.length,
      }),
    );
    assert.isDefined(planAntigravitySkillDispatch("用$webterminal: 检查", skills));

    // Supports CJK punctuation & parentheses naturally
    const cjk = planAntigravitySkillDispatch(
      "请按$maintain-skills-cleanly，以及（$webterminal）处理。",
      skills,
    );
    assert.isDefined(cjk);
    assert.deepEqual(cjk.invokedPaths, [
      "/home/user/.agents/skills/maintain-skills-cleanly/SKILL.md",
      "/home/user/.agents/skills/webterminal/SKILL.md",
    ]);
  });
});
