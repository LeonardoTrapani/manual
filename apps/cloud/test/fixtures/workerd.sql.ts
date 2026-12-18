// Test-only Worker for plain workerd: a Durable Object's own SQLite, its transactions and Alchemy's
// migration applier, as a space opens with them (manual/src/core/migrations.ts), and nothing in
// between. Each path is a Durable Object of its own, so each starts empty.

import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { migrate } from "manual/src/core/migrations.ts";
import { utf16Length } from "manual/src/core/store.ts";
import { alchemyMigrations } from "manual/test/fixtures/alchemyMigrations.ts";

interface Bindings {
  readonly SPACE: DurableObjectNamespace;
  /** The space's migration files, read as Alchemy reads them (workerd.ts). */
  readonly MIGRATIONS: Parameters<typeof alchemyMigrations>[1];
  /** Databases the code before Alchemy's migrations wrote (manual/test/fixtures). */
  readonly V7: string;
  readonly V9: string;
  readonly V13: string;
  readonly V14: string;
  readonly V15: string;
}

const HISTORY = "__alchemy_migrations";

/** The files deployed before Alchemy's migrations, which the version 9 database ran. */
const DEPLOYED = 9;

/** The files deployed with the PDF release, which the version 13 database ran. */
const PDF_RELEASE = 13;

/** The index migration 14 makes, the one object a version 13 database lacks. */
const UNSEEN_ERASURES = "reviews_unseen_erasures";

export class WorkerdSql {
  readonly #storage: DurableObjectStorage;
  readonly #env: Bindings;

  constructor({ storage }: DurableObjectState, env: Bindings) {
    this.#storage = storage;
    this.#env = env;
  }

  #rows(query: string) {
    return this.#storage.sql.exec(query).toArray();
  }

  #insert(value: string) {
    this.#storage.sql.exec("INSERT INTO t (v) VALUES (?)", value);
  }

  /** The schema as one text, every object but the history table and `except`, in a stable order. */
  #schema(except = HISTORY) {
    return this.#storage.sql
      .exec<{ readonly text: string }>(
        `SELECT group_concat(type || ' ' || name || ' ' || ifnull(sql, ''), char(10)) AS text
         FROM (SELECT type, name, sql FROM sqlite_master WHERE name NOT IN ('${HISTORY}', ?)
               ORDER BY type, name)`,
        except,
      )
      .one().text;
  }

  #names() {
    return Arr.map(
      this.#rows(`SELECT name FROM sqlite_master WHERE name <> '${HISTORY}' ORDER BY name`),
      (row) => String(row.name),
    );
  }

  #history() {
    return Arr.map(this.#rows(`SELECT name, hash FROM "${HISTORY}" ORDER BY id`), (row) => [
      row.name,
      row.hash,
    ]);
  }

  #versions() {
    return Arr.map(this.#rows("SELECT version FROM schema_version ORDER BY version"), (row) =>
      Number(row.version),
    );
  }

  #migrate(records = this.#env.MIGRATIONS) {
    migrate(this.#storage, alchemyMigrations(this.#storage, records));
  }

  /** An inner transaction that fails, caught by the outer one; then an outer one that fails. */
  #nested() {
    const storage = this.#storage;

    storage.sql.exec("CREATE TABLE t (v TEXT)");

    storage.transactionSync(() => {
      this.#insert("outer");

      try {
        storage.transactionSync(() => {
          this.#insert("inner");
          throw new Error("inner fails");
        });
      } catch {
        // The outer transaction goes on without the inner one's writes.
      }
    });

    const caught = this.#rows("SELECT v FROM t ORDER BY v");

    try {
      storage.transactionSync(() => {
        storage.transactionSync(() => this.#insert("committed inner"));
        this.#insert("outer");
        throw new Error("outer fails");
      });
    } catch {
      // Both are gone.
    }

    return { caught, thrown: this.#rows("SELECT v FROM t WHERE v <> 'outer' ORDER BY v") };
  }

  /** A new space's migrations, applied inside the transaction that opens it. */
  #fresh() {
    this.#migrate();

    return { history: this.#history(), versions: this.#versions() };
  }

  /** A version 9 database, opened with the nine files it ran, then with every file. */
  #v9() {
    this.#storage.sql.exec(this.#env.V9);

    const schema = this.#schema();

    this.#migrate(Arr.take(this.#env.MIGRATIONS, DEPLOYED));

    const opened = { history: this.#history(), schemaKept: this.#schema() === schema };

    this.#migrate();

    return { ...opened, again: this.#history(), versions: this.#versions() };
  }

  /**
   * A dump, a statement at a time: workerd refuses a statement over 100 KB. Each of a dump ends a
   * line, and the next one starts with a keyword in capitals.
   */
  #load(dump: string) {
    Arr.forEach(Str.split(/;\n(?=[A-Z])/u)(dump), (statement) => {
      this.#storage.sql.exec(statement);
    });
  }

  /**
   * Every row of every table but `except`, as one text SQLite writes (`quote`): what no migration
   * may change.
   */
  #data(except = "") {
    const tables = this.#storage.sql
      .exec(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '!_%' ESCAPE '!' AND name NOT LIKE 'sqlite!_%' ESCAPE '!' AND name <> ? ORDER BY name`,
        except,
      )
      .toArray();

    return Arr.join(
      Arr.map(tables, ({ name }) => {
        const columns = Arr.map(
          this.#rows(`PRAGMA table_info("${String(name)}")`),
          (column) => `quote("${String(column.name)}")`,
        );

        const rows = this.#storage.sql
          .exec<{ readonly text: string }>(
            `SELECT coalesce(group_concat(${Arr.join(columns, " || '|' || ")}, ';'), '') AS text
             FROM (SELECT * FROM "${String(name)}" ORDER BY rowid)`,
          )
          .one().text;

        return `${String(name)}: ${rows}`;
      }),
      "\n",
    );
  }

  /** A database the code before wrote, opened twice with `files`, the files it ran. */
  #adopted(dump: string, files: Bindings["MIGRATIONS"]) {
    this.#load(dump);

    const schema = this.#schema();
    const data = this.#data();

    this.#migrate(files);

    const opened = {
      history: this.#history(),
      schemaKept: this.#schema() === schema,
      dataKept: this.#data() === data,
    };

    this.#migrate(files);

    return {
      ...opened,
      again: this.#history(),
      keptAgain: this.#schema() === schema && this.#data() === data,
      versions: this.#versions(),
    };
  }

  /** A version 13 database of the PDF release, opened twice with the files to 14: 14 runs, once. */
  #v13to14() {
    this.#load(this.#env.V13);

    const names = this.#names();
    const schema = this.#schema();
    const data = this.#data("schema_version");

    this.#migrate(Arr.take(this.#env.MIGRATIONS, 14));

    const opened = {
      history: this.#history(),
      added: Arr.difference(this.#names(), names),
      schemaKept: this.#schema(UNSEEN_ERASURES) === schema,
      dataKept: this.#data("schema_version") === data,
    };

    const upgraded = { schema: this.#schema(), data: this.#data() };

    // Running 14 again would throw: its index is there.
    this.#migrate(Arr.take(this.#env.MIGRATIONS, 14));

    return {
      ...opened,
      again: this.#history(),
      keptAgain: this.#schema() === upgraded.schema && this.#data() === upgraded.data,
      versions: this.#versions(),
    };
  }

  /**
   * A version 14 database opened with every file: 15 runs, once, and numbers the submitted reviews
   * in the order of their submission.
   */
  #v14to15() {
    this.#load(this.#env.V14);

    const bySubmission = Arr.map(
      this.#rows(
        "SELECT client_id FROM reviews WHERE state = 'submitted' ORDER BY submitted_at, rowid",
      ),
      (row) => String(row.client_id),
    );

    this.#migrate();

    const opened = {
      history: this.#history(),
      numbered: Arr.map(
        this.#rows(
          "SELECT client_id, submitted_seq FROM reviews WHERE state = 'submitted' ORDER BY submitted_seq",
        ),
        (row) => [String(row.client_id), Number(row.submitted_seq)],
      ),
      bySubmission,
    };

    const upgraded = { schema: this.#schema(), data: this.#data() };

    // Running 15 again would throw: its column is there.
    this.#migrate();

    return {
      ...opened,
      keptAgain: this.#schema() === upgraded.schema && this.#data() === upgraded.data,
      versions: this.#versions(),
    };
  }

  /** A version 7 database whose migration 8 fails, then opened as it is. */
  #v7() {
    this.#storage.sql.exec(this.#env.V7);

    const schema = this.#schema();

    const failing = Arr.map(this.#env.MIGRATIONS, (record) =>
      record.name === "0008_reviews.sql"
        ? { ...record, statements: [...record.statements, "INSERT INTO no_such_table VALUES (1)"] }
        : record,
    );

    const failed = attempt(() => this.#migrate(failing));
    const left = { failed, schemaKept: this.#schema() === schema, tables: this.#tables() };

    this.#migrate();

    return { ...left, history: this.#history(), versions: this.#versions() };
  }

  #tables() {
    return Arr.map(
      this.#rows(`SELECT name FROM sqlite_master WHERE name IN ('${HISTORY}', 'reviews')`),
      (row) => row.name,
    );
  }

  /** Text as JavaScript and as the store's SQL count it, in UTF-16 units. */
  #utf16() {
    const texts = [
      "",
      "abc",
      "\u00e9\u20ac",
      "\u{1F600}",
      "a\u{40000}b\u{10FFFF}",
      Str.repeat(20)("\u{100000}"),
      // SQLite's own length stops at a NUL; the store's count does not.
      "a\u0000b",
      "\u0000\u{1F600}\u0000",
      `{\u0000${Str.repeat(20_001)("x")}`,
    ];

    return Arr.map(texts, (text) => [
      text.length,
      this.#storage.sql.exec<{ readonly n: number }>(`SELECT ${utf16Length("?1")} AS n`, text).one()
        .n,
    ]);
  }

  fetch(request: Request) {
    switch (new URL(request.url).pathname) {
      case "/utf16":
        return Response.json(this.#utf16());
      case "/nested":
        return Response.json(this.#nested());
      case "/fresh":
        return Response.json(this.#fresh());
      case "/v9":
        return Response.json(this.#v9());
      case "/v13":
        return Response.json(
          this.#adopted(this.#env.V13, Arr.take(this.#env.MIGRATIONS, PDF_RELEASE)),
        );
      case "/v13to14":
        return Response.json(this.#v13to14());
      case "/v14":
        return Response.json(this.#adopted(this.#env.V14, Arr.take(this.#env.MIGRATIONS, 14)));
      case "/v14to15":
        return Response.json(this.#v14to15());
      case "/v15":
        return Response.json(this.#adopted(this.#env.V15, this.#env.MIGRATIONS));
      case "/v7":
        return Response.json(this.#v7());
      default:
        return new Response("not found", { status: 404 });
    }
  }
}

/** The message of what `run` threw; none when it did not throw. */
const attempt = (run: () => void) => {
  try {
    run();

    return null;
  } catch (cause) {
    return String(cause);
  }
};

export default {
  fetch: (request: Request, { SPACE }: Bindings) =>
    SPACE.get(SPACE.idFromName(new URL(request.url).pathname)).fetch(request),
};
