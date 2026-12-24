"""second looks: some images go to a second person, and the answers are compared

Revision ID: 0008_second_looks
Revises: 0007_queue_and_questions
"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision = "0008_second_looks"
down_revision = "0007_queue_and_questions"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "dataset_settings",
        sa.Column("dataset", sa.String(64), primary_key=True),
        sa.Column("check_share", sa.Float, nullable=False, server_default="0"))
    op.create_table(
        "checks",
        sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("dataset", sa.String(64), nullable=False),
        sa.Column("stem", sa.String(128), nullable=False),
        sa.Column("review_id", sa.Integer, sa.ForeignKey("reviews.id"), nullable=False),
        sa.Column("status", sa.String(8), nullable=False, server_default="open"),
        sa.Column("answer_id", sa.Integer, sa.ForeignKey("reviews.id"), nullable=True),
        sa.Column("second_label", sa.Text, nullable=True),
        sa.Column("result", postgresql.JSONB, nullable=True),
        sa.Column("settled_by", sa.Integer, sa.ForeignKey("reviews.id"), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()))
    op.create_index("uq_unsettled_check", "checks", ["dataset", "stem"], unique=True,
                    postgresql_where=sa.text("status IN ('open', 'disputed')"))
    op.create_index("ix_checks_dataset", "checks", ["dataset", "status", "id"])
    op.add_column("leases", sa.Column("check_id", sa.Integer, sa.ForeignKey("checks.id"),
                                      nullable=True))
    op.add_column("reviews", sa.Column("second_look", sa.Boolean, nullable=False,
                                       server_default=sa.false()))
    # The latest decision about an image is never a second look.
    op.drop_index("ix_reviews_standing", table_name="reviews")
    op.create_index("ix_reviews_standing", "reviews", ["dataset", "stem", "id"],
                    postgresql_include=["user_id", "action", "created_at"],
                    postgresql_where=sa.text("undone_at IS NULL AND NOT second_look"))


def downgrade() -> None:
    # Without the columns that tell them apart, a second look would become a
    # decision about the image, and its lease one to decide about it.
    op.execute("UPDATE leases SET released_at = now() "
               "WHERE check_id IS NOT NULL AND released_at IS NULL")
    op.drop_column("leases", "check_id")
    op.drop_table("checks")
    op.execute("DELETE FROM reviews WHERE second_look")
    op.drop_index("ix_reviews_standing", table_name="reviews")
    op.drop_column("reviews", "second_look")
    op.create_index("ix_reviews_standing", "reviews", ["dataset", "stem", "id"],
                    postgresql_include=["user_id", "action", "created_at"],
                    postgresql_where=sa.text("undone_at IS NULL"))
    op.drop_table("dataset_settings")
