from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

# FastAPI answers up to 40 requests at once and each keeps a connection to the
# end; the background threads need theirs too. With fewer, a burst of saves or
# one long scan makes everybody else wait for a connection until they time out.
# The total stays well under the 100 that Postgres allows by default.
POOL = {"pool_size": 10, "max_overflow": 40}


def make_engine(db_url: str, **options):
    return create_engine(db_url, pool_pre_ping=True, future=True, **{**POOL, **options})


def make_session_factory(engine):
    return sessionmaker(bind=engine, autoflush=False, expire_on_commit=False, future=True)
