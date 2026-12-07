//! The database's tables and columns, for the schema browser and SQL
//! autocomplete.
//!
//! One catalog query per engine, run once after connecting (nothing else is
//! running then) and again on refresh. Postgres and MySQL read
//! `information_schema`, SQLite reads `sqlite_master` with
//! `pragma_table_info`. Rows arrive ordered by table, so building the tree is
//! one pass.

use serde::Serialize;

/// Columns past this are not loaded. A warehouse with a hundred thousand
/// columns would otherwise send megabytes over IPC for an autocomplete list.
pub const MAX_COLUMNS: usize = 50_000;

#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct Schema {
    /// Where unqualified names resolve: `public` (or the search path's first
    /// schema) on Postgres, the database on MySQL, `main` on SQLite. A table
    /// here is suggested bare; one elsewhere, as `schema.table`.
    pub default_schema: String,
    pub tables: Vec<Table>,
    /// More than [`MAX_COLUMNS`] columns: the rest were not loaded.
    pub truncated: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct Table {
    pub schema: String,
    pub name: String,
    pub view: bool,
    pub columns: Vec<Column>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct Column {
    pub name: String,
    /// The type as the engine names it (`integer`, `varchar(255)`, `TEXT`).
    pub ty: String,
}

/// One catalog row: schema, table, table type, column, column type.
pub(crate) type CatalogRow = [String; 5];

/// Build the tree from catalog rows ordered by (schema, table). O(rows).
pub(crate) fn build(default_schema: String, rows: impl IntoIterator<Item = CatalogRow>) -> Schema {
    let mut s = Schema { default_schema, ..Schema::default() };
    for (n, [schema, table, kind, column, ty]) in rows.into_iter().enumerate() {
        if n == MAX_COLUMNS {
            s.truncated = true;
            break;
        }
        let same = s.tables.last().is_some_and(|t| t.schema == schema && t.name == table);
        if !same {
            s.tables.push(Table {
                schema,
                name: table,
                // information_schema says "VIEW" (and "SYSTEM VIEW" on
                // MySQL); sqlite_master says "view".
                view: kind.to_ascii_lowercase().contains("view"),
                columns: Vec::new(),
            });
        }
        if let Some(t) = s.tables.last_mut() {
            t.columns.push(Column { name: column, ty });
        }
    }
    s
}

/// Ordered by table, one row per column. `::text` because the catalog's
/// columns are domain types (`sql_identifier`) that the driver will not
/// decode as strings. One extra row to notice truncation.
pub(crate) const PG: &str = "
    select c.table_schema::text, c.table_name::text, t.table_type::text,
           c.column_name::text, c.data_type::text
    from information_schema.columns c
    join information_schema.tables t
      on t.table_schema = c.table_schema and t.table_name = c.table_name
    where c.table_schema not in ('pg_catalog', 'information_schema')
      and c.table_schema not like 'pg\\_toast%'
    order by c.table_schema, c.table_name, c.ordinal_position
    limit 50001";

pub(crate) const PG_DEFAULT: &str = "select coalesce(current_schema()::text, 'public')";

/// The connected database only: a server's other databases are not what the
/// query editor is talking to.
pub(crate) const MY: &str = "
    select c.table_schema, c.table_name, t.table_type, c.column_name, c.column_type
    from information_schema.columns c
    join information_schema.tables t
      on t.table_schema = c.table_schema and t.table_name = c.table_name
    where c.table_schema = database()
    order by c.table_name, c.ordinal_position
    limit 50001";

pub(crate) const MY_DEFAULT: &str = "select coalesce(database(), '')";

pub(crate) const LITE: &str = "
    select 'main', m.name, m.type, p.name, p.type
    from sqlite_master m join pragma_table_info(m.name) p
    where m.type in ('table', 'view') and m.name not like 'sqlite\\_%' escape '\\'
    order by m.name, p.cid
    limit 50001";

pub(crate) async fn load_pg(c: &tokio_postgres::Client) -> Result<Schema, String> {
    let e = |e: tokio_postgres::Error| format!("reading the schema: {e}");
    let default: String = c.query_one(PG_DEFAULT, &[]).await.map_err(e)?.get(0);
    let rows = c.query(PG, &[]).await.map_err(e)?;
    Ok(build(
        default,
        rows.iter().map(|r| std::array::from_fn(|i| r.get::<_, Option<String>>(i).unwrap_or_default())),
    ))
}

pub(crate) async fn load_my(c: &mut mysql_async::Conn) -> Result<Schema, String> {
    use mysql_async::prelude::Queryable;
    let e = |e: mysql_async::Error| format!("reading the schema: {e}");
    let default: Option<String> = c.query_first(MY_DEFAULT).await.map_err(e)?;
    type R = (String, String, String, String, String);
    let rows: Vec<R> = c.query(MY).await.map_err(e)?;
    Ok(build(default.unwrap_or_default(), rows.into_iter().map(|(a, b, k, d, t)| [a, b, k, d, t])))
}

pub(crate) fn load_lite(c: &rusqlite::Connection) -> Result<Schema, String> {
    let e = |e: rusqlite::Error| format!("reading the schema: {e}");
    let mut st = c.prepare(LITE).map_err(e)?;
    let rows = st
        .query_map([], |r| {
            let get = |i| r.get::<_, Option<String>>(i).map(Option::unwrap_or_default);
            Ok([get(0)?, get(1)?, get(2)?, get(3)?, get(4)?])
        })
        .map_err(e)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(e)?;
    Ok(build("main".into(), rows))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(s: &str, t: &str, k: &str, c: &str, ty: &str) -> CatalogRow {
        [s.into(), t.into(), k.into(), c.into(), ty.into()]
    }

    #[test]
    fn rows_group_into_tables_in_order() {
        let s = build(
            "public".into(),
            [
                row("public", "users", "BASE TABLE", "id", "integer"),
                row("public", "users", "BASE TABLE", "email", "text"),
                row("public", "active_users", "VIEW", "id", "integer"),
                // Same table name, other schema: a different table.
                row("audit", "users", "BASE TABLE", "at", "timestamp"),
            ],
        );
        assert_eq!(s.tables.len(), 3);
        assert_eq!(s.tables[0].name, "users");
        assert_eq!(s.tables[0].columns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["id", "email"]);
        assert!(s.tables[1].view);
        assert!(!s.tables[0].view);
        assert_eq!((s.tables[2].schema.as_str(), s.tables[2].name.as_str()), ("audit", "users"));
        assert!(!s.truncated);
    }

    #[test]
    fn sqlite_lists_tables_views_and_columns_in_order_and_hides_its_own() {
        let c = rusqlite::Connection::open_in_memory().unwrap();
        c.execute_batch(
            "create table users (id integer primary key, email text not null);
             create table orders (id integer, user_id integer references users(id), total real);
             create view big_orders as select id, total from orders where total > 100;
             create index orders_user on orders(user_id);
             create table t_ (x);", // `_` must not match like a wildcard below
        )
        .unwrap();
        // AUTOINCREMENT makes SQLite create its own sqlite_sequence table.
        c.execute_batch("create table seq (id integer primary key autoincrement)").unwrap();

        let s = load_lite(&c).unwrap();
        assert_eq!(s.default_schema, "main");
        let names: Vec<&str> = s.tables.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(names, ["big_orders", "orders", "seq", "t_", "users"], "sqlite_* tables are internal");
        let orders = &s.tables[1];
        assert_eq!(orders.columns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["id", "user_id", "total"]);
        assert_eq!(orders.columns[2].ty, "REAL");
        assert!(s.tables[0].view);
        assert!(!orders.view);
    }

    #[test]
    fn a_huge_catalog_is_cut_and_says_so() {
        let rows = (0..MAX_COLUMNS + 1).map(|i| row("public", "wide", "BASE TABLE", &format!("c{i}"), "int"));
        let s = build("public".into(), rows);
        assert!(s.truncated);
        assert_eq!(s.tables[0].columns.len(), MAX_COLUMNS);
    }
}
