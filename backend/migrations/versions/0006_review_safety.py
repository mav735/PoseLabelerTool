"""review safety: undo history, flag reasons, dedup lease expiry, longer stems

Revision ID: 0006_review_safety
Revises: 0005_pending_changes
"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision = "0006_review_safety"
down_revision = "0005_pending_changes"
branch_labels = None
depends_on = None

# Stems come from file names. 32 characters rejected ordinary exports (Roboflow
# names run past 60), and one such name failed the scan of the whole dataset.
_STEMS = (("images", "stem"), ("leases", "stem"), ("reviews", "stem"),
          ("dedup_pairs", "keeper_stem"), ("dedup_pairs", "dup_stem"),
          ("pred_cache", "stem"))


def upgrade() -> None:
    for table, column in _STEMS:
        op.alter_column(table, column, type_=sa.String(128), existing_type=sa.String(32),
                        existing_nullable=False)
    op.alter_column("pred_cache", "model_key", type_=sa.String(255),
                    existing_type=sa.String(128), existing_nullable=False)
    op.alter_column("dedup_pairs", "action", type_=sa.String(16),
                    existing_type=sa.String(8), existing_nullable=True)
    op.add_column("images", sa.Column("flag_score", sa.Float, nullable=True))
    op.add_column("images", sa.Column("flag_reason", sa.Text, nullable=True))
    op.add_column("reviews", sa.Column("before", postgresql.JSONB, nullable=True))
    op.add_column("reviews", sa.Column("undone_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column("dedup_pairs", sa.Column("leased_at", sa.DateTime(timezone=True), nullable=True))


def downgrade() -> None:
    op.drop_column("dedup_pairs", "leased_at")
    op.drop_column("reviews", "undone_at")
    op.drop_column("reviews", "before")
    op.drop_column("images", "flag_reason")
    op.drop_column("images", "flag_score")
    op.alter_column("pred_cache", "model_key", type_=sa.String(128),
                    existing_type=sa.String(255), existing_nullable=False)
    op.alter_column("dedup_pairs", "action", type_=sa.String(8),
                    existing_type=sa.String(16), existing_nullable=True)
    for table, column in _STEMS:
        op.alter_column(table, column, type_=sa.String(32), existing_type=sa.String(128),
                        existing_nullable=False)
