// The `manual` skill (skills/manual/SKILL.md), served natively through the MCP Skills extension
// (io.modelcontextprotocol/skills): `skills/list`, `skills/get`, and `resources/read` of its one
// file. The text is the repository's file itself, never a copy: bundled as a Text module in a Worker,
// read from disk by the tests on Node (`#manual-skill` in package.json). Frontmatter, digest and
// size all come from those same bytes, here.

import { Effect, Option, Predicate, Result, Schema } from "effect";
import * as Arr from "effect/Array";
import { Yaml } from "effect/encoding";
import * as Str from "effect/String";
import skillText from "#manual-skill";

import { sha256 } from "../core/ids.ts";
import { utf8Bytes } from "../files/bytes.ts";

const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";

/** `skill://<skill-path>/SKILL.md`: the last segment of the skill path is its frontmatter `name`. */
export const SKILL_URI = "skill://manual/SKILL.md";

const SKILL_NAME = "manual";

const SKILL_SCHEME = "skill://";

/** A freshness hint for hosts' caches: the skill only changes with a deploy. */
const TTL_MS = 300_000;

/** The same skill for every caller, whoever asks. */
const CACHE_SCOPE = "public";

const CACHE = { resultType: "complete", ttlMs: TTL_MS, cacheScope: CACHE_SCOPE } as const;

/** The SKILL.md YAML frontmatter as JSON, every key the author wrote. */
export type Frontmatter = Readonly<Record<string, Schema.Json>>;

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u;

const decodeFrontmatter = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json));

/** The frontmatter of a SKILL.md, read with Effect's YAML 1.2 parser: a mapping of JSON values. */
export const parseFrontmatter = (text: string): Result.Result<Frontmatter, string> => {
  const block = FRONTMATTER.exec(text);

  if (block === null) return Result.fail("SKILL.md does not start with a --- frontmatter block");

  return Yaml.parse(block[1] ?? "").pipe(
    Result.mapError((error) => `Invalid frontmatter: ${error.message}`),
    Result.flatMap((value) =>
      Option.match(decodeFrontmatter(value), {
        onNone: () => Result.fail("The frontmatter is not a mapping"),
        onSome: (frontmatter) => Result.succeed(frontmatter),
      }),
    ),
  );
};

interface SkillResource {
  readonly uri: string;
  readonly digest: string;
  readonly size: number;
}

export interface Skill {
  readonly uri: string;
  readonly frontmatter: Frontmatter;
  readonly resources: ReadonlyArray<SkillResource>;
}

/** The description an entry needs, when the frontmatter has one. */
const descriptionOf = (frontmatter: Frontmatter) =>
  Option.filter(Option.fromNullishOr(frontmatter["description"]), Predicate.isString).pipe(
    Option.filter(Str.isNonEmpty),
  );

/** The skill served from `text`, after checking what the extension asks of its frontmatter. */
export const skillOf = (text: string): Result.Result<Skill, string> =>
  Result.flatMap(parseFrontmatter(text), (frontmatter) => {
    if (frontmatter["name"] !== SKILL_NAME) {
      return Result.fail(`SKILL.md must be named ${SKILL_NAME}, as its URI ${SKILL_URI} says`);
    }

    if (Option.isNone(descriptionOf(frontmatter))) {
      return Result.fail("SKILL.md has no description");
    }

    const bytes = utf8Bytes(text);

    return Result.succeed({
      uri: SKILL_URI,
      frontmatter,
      resources: [{ uri: SKILL_URI, digest: `sha256:${sha256(bytes)}`, size: bytes.byteLength }],
    });
  });

/** A failed skill lookup, as the extension words it: Invalid params. */
interface SkillMiss {
  readonly code: -32602;
  readonly message: string;
}

const missing = (message: string): SkillMiss => ({ code: -32602, message });

/** Whether `uri` names a file of a skill, served or not. */
export const isSkillUri = Str.startsWith(SKILL_SCHEME);

/** The answers of the Skills extension and of the skill's one file, `text`. */
const skillAnswers = (skill: Skill, text: string) => ({
  /** `capabilities.extensions`: no optional feature (one file, so no `resources/directory/read`). */
  extension: { [SKILLS_EXTENSION]: {} },
  /** Its entry in `resources/list`, named and described from the frontmatter. */
  resource: {
    uri: skill.uri,
    name: SKILL_NAME,
    title: "Manual skill",
    description: Option.getOrElse(descriptionOf(skill.frontmatter), () => ""),
    mimeType: "text/markdown",
    size: Arr.reduce(skill.resources, 0, (total, file) => total + file.size),
  },
  list: { ...CACHE, skills: [skill] },
  get: (uri: Option.Option<string>): Result.Result<object, SkillMiss> =>
    Option.match(uri, {
      onNone: () => Result.fail(missing("skills/get needs params.uri, the URI of a SKILL.md")),
      onSome: (asked) =>
        asked === skill.uri
          ? Result.succeed({ ...CACHE, skill })
          : Result.fail(missing(`No skill is served at ${asked}; skills/list names ${skill.uri}`)),
    }),
  read: (uri: string): Result.Result<object, SkillMiss> =>
    uri === skill.uri
      ? Result.succeed({ ...CACHE, contents: [{ uri, mimeType: "text/markdown", text }] })
      : Result.fail(missing(`No skill file is served at ${uri}`)),
});

export type SkillAnswers = ReturnType<typeof skillAnswers>;

/** The `manual` skill as this build serves it. A SKILL.md it cannot describe stops the server. */
export const ManualSkill: Effect.Effect<SkillAnswers> = Effect.suspend(() =>
  Result.match(skillOf(skillText), {
    onFailure: (reason) => Effect.die(new Error(`skills/manual/SKILL.md: ${reason}`)),
    onSuccess: (skill) => Effect.succeed(skillAnswers(skill, skillText)),
  }),
);
