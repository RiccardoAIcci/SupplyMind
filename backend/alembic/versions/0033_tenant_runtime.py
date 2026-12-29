"""Close the dashboard policy gap and provision the restricted runtime role."""

import sqlalchemy as sa

from alembic import op

revision = "0033_tenant_runtime"
down_revision = "0032_evolution_iteration"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("dataset_versions", sa.Column("examples", sa.JSON(), nullable=True))
    if op.get_bind().dialect.name != "postgresql":
        return
    op.execute("ALTER TABLE public.dashboard_refresh_tasks ENABLE ROW LEVEL SECURITY")
    op.execute("""
        CREATE POLICY tenant_isolation ON public.dashboard_refresh_tasks
        USING (tenant_id = current_setting('app.tenant_id', true))
        WITH CHECK (tenant_id = current_setting('app.tenant_id', true))
    """)
    op.execute("""
        DO $$ BEGIN
            IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'supplymind_app') THEN
                CREATE ROLE supplymind_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
                    NOREPLICATION NOBYPASSRLS;
            ELSIF EXISTS (SELECT FROM pg_roles WHERE rolname = 'supplymind_app' AND
                (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls))
                OR EXISTS (SELECT FROM pg_auth_members WHERE member = 'supplymind_app'::regrole)
                OR EXISTS (SELECT FROM pg_database WHERE datname=current_database() AND datdba='supplymind_app'::regrole)
                OR EXISTS (SELECT FROM pg_namespace WHERE nspname='public' AND nspowner='supplymind_app'::regrole)
                OR EXISTS (SELECT FROM pg_class WHERE relnamespace='public'::regnamespace AND relowner='supplymind_app'::regrole)
            THEN
                RAISE EXCEPTION 'Existing runtime role has incompatible privileges';
            END IF;
        END $$
    """)
    op.execute("""
        CREATE FUNCTION public.invitation_organization(digest text) RETURNS varchar
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
        AS $$ SELECT organization_id FROM public.member_invitations WHERE token_hash = digest $$
    """)
    op.execute("REVOKE ALL ON FUNCTION public.invitation_organization(text) FROM PUBLIC")
    op.execute("GRANT EXECUTE ON FUNCTION public.invitation_organization(text) TO supplymind_app")
    op.execute("""
        CREATE VIEW public.platform_resource_counts AS
        SELECT o.id AS organization_id,
            (SELECT count(*) FROM public.data_sources s WHERE s.tenant_id = o.id) AS data_source_count,
            (SELECT count(*) FROM public.knowledge_bases k WHERE k.tenant_id = o.id) AS knowledge_base_count,
            (SELECT count(*) FROM public.reports r WHERE r.tenant_id = o.id) AS report_count
        FROM public.organizations o
    """)
    # Beat only needs tenant identifiers for the next batch. The worker claims
    # each row under its tenant policy, with SKIP LOCKED.
    op.execute("""
        CREATE FUNCTION public.ready_outbox_tenants() RETURNS SETOF varchar
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
        AS $$ SELECT tenant_id FROM public.outbox_events
              WHERE status IN ('pending', 'processing') AND available_at <= CURRENT_TIMESTAMP
              GROUP BY tenant_id ORDER BY min(available_at), tenant_id LIMIT 50 $$
    """)
    op.execute("REVOKE ALL ON FUNCTION public.ready_outbox_tenants() FROM PUBLIC")
    op.execute("GRANT EXECUTE ON FUNCTION public.ready_outbox_tenants() TO supplymind_app")
    op.execute("GRANT USAGE ON SCHEMA public TO supplymind_app")
    op.execute("GRANT SELECT ON public.platform_resource_counts TO supplymind_app")
    # Limit grants to SupplyMind identity and tenant tables. Migration metadata
    # and independently managed objects in public stay outside the runtime role.
    op.execute("""
        DO $$ DECLARE t record; BEGIN
          FOR t IN SELECT c.oid::regclass AS name FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relkind = 'r' AND (
              c.relname IN ('users','organizations','memberships','member_invitations',
                            'refresh_tokens','oidc_login_states')
              OR EXISTS (SELECT FROM pg_attribute WHERE attrelid=c.oid AND attname='tenant_id'
                         AND NOT attisdropped AND c.relrowsecurity))
          LOOP
            EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %s TO supplymind_app', t.name);
          END LOOP;
        END $$
    """)


def downgrade():
    if op.get_bind().dialect.name == "postgresql":
        op.execute("DROP FUNCTION public.ready_outbox_tenants()")
        op.execute("REVOKE ALL ON public.dashboard_refresh_tasks FROM supplymind_app")
        op.execute("DROP VIEW public.platform_resource_counts")
        op.execute("DROP FUNCTION public.invitation_organization(text)")
        op.execute("DROP POLICY tenant_isolation ON public.dashboard_refresh_tasks")
        op.execute("ALTER TABLE public.dashboard_refresh_tasks DISABLE ROW LEVEL SECURITY")
        # Roles are cluster-wide and may serve other databases.
    op.drop_column("dataset_versions", "examples")
