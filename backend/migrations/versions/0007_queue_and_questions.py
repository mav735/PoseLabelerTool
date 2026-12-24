"""queue: images set aside with a question, leases taken ahead, fuller predictions

Revision ID: 0007_queue_and_questions
Revises: 0006_review_safety
"""
from alembic import op
import sqlalchemy as sa

revision = "0007_queue_and_questions"
down_revision = "0006_review_safety"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("images", sa.Column("question", sa.Text, nullable=True))
    op.add_column("images", sa.Column("asked_by", sa.Integer, sa.ForeignKey("users.id"),
                                      nullable=True))
    op.add_column("images", sa.Column("asked_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column("leases", sa.Column("ahead", sa.Boolean, nullable=False,
                                      server_default=sa.false()))
    op.add_column("leases", sa.Column("queue_order", sa.String(16), nullable=False,
                                      server_default="name"))
    op.add_column("reviews", sa.Column("comment", sa.Text, nullable=True))
    op.create_index("ix_reviews_standing", "reviews", ["dataset", "stem", "id"],
                    postgresql_include=["user_id", "action", "created_at"],
                    postgresql_where=sa.text("undone_at IS NULL"))
    # Only a cache, and its rows lack the confidence and the box.
    op.execute("DELETE FROM pred_cache")


def downgrade() -> None:
    op.execute("DELETE FROM pred_cache")
    op.drop_index("ix_reviews_standing", table_name="reviews")
    op.drop_column("reviews", "comment")
    op.drop_column("leases", "queue_order")
    op.drop_column("leases", "ahead")
    op.drop_column("images", "asked_at")
    op.drop_column("images", "asked_by")
    op.drop_column("images", "question")
