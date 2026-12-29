from dataclasses import dataclass

from sqlglot import exp, parse
from sqlglot.errors import SqlglotError
from sqlglot.optimizer.scope import traverse_scope


class SQLGuardError(ValueError):
    pass


@dataclass(frozen=True)
class GuardedSQL:
    sql: str
    tables: tuple[str, ...]


FORBIDDEN_FUNCTIONS = {"pg_sleep", "load_file", "sleep", "benchmark"}


def validate_read_only_sql(
    sql: str,
    allowed_tables: set[str],
    max_rows: int = 500,
    *,
    dialect: str | None = None,
    allowed_schema: str | None = None,
) -> GuardedSQL:
    if not sql or len(sql) > 20_000 or max_rows < 1:
        raise SQLGuardError("Invalid SQL or row limit")
    try:
        statements = parse(sql, read=dialect)
        if len(statements) != 1 or not isinstance(statements[0], exp.Query):
            raise SQLGuardError("Only one SELECT or WITH query is allowed")
        statement = statements[0]
        if statement.find(exp.DDL, exp.DML, exp.Into, exp.Lock, exp.Hint):
            raise SQLGuardError("Only read-only queries are allowed")
        tables = set()
        for table in statement.find_all(exp.Table):
            if table.catalog or (table.db and table.db != allowed_schema):
                raise SQLGuardError("Table schema is not approved")
            if not isinstance(table.this, exp.Identifier):
                raise SQLGuardError("Only named tables are allowed")
        for scope in traverse_scope(statement):
            for _, source in scope.selected_sources.values():
                if isinstance(source, exp.Table):
                    tables.add(source.name)
        if not tables:
            raise SQLGuardError("Query must reference an approved table")
        if unknown := tables - allowed_tables:
            raise SQLGuardError(f"Table is not approved: {', '.join(sorted(unknown))}")
        functions = {fn.name.lower() for fn in statement.find_all(exp.Anonymous)}
        if functions & FORBIDDEN_FUNCTIONS:
            raise SQLGuardError("Query uses a forbidden function")

        limit = statement.args.get("limit")
        count = limit.expression if isinstance(limit, exp.Limit) else None
        if (
            not isinstance(count, exp.Literal)
            or not count.is_int
            or limit.args.get("limit_options")
            or len(count.this) > len(str(max_rows))
            or not 0 <= int(count.this) <= max_rows
        ):
            statement = statement.limit(max_rows)
        # SQLAlchemy text() expects :name even when the PostgreSQL generator
        # normally emits psycopg's driver-level %(name)s placeholder.
        for parameter in list(statement.find_all(exp.Placeholder)):
            if parameter.name.isidentifier():
                parameter.replace(exp.Var(this=":" + parameter.name))
        return GuardedSQL(statement.sql(dialect=dialect, comments=False), tuple(sorted(tables)))
    except SqlglotError as exc:
        raise SQLGuardError("SQL cannot be parsed") from exc
