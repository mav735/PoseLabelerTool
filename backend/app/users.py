from sqlalchemy import func
from sqlalchemy.dialects.postgresql import insert
from app.models import User


def get_or_create_user(session, username: str) -> User:
    # One statement, so that two first logins under the same name cannot both
    # try to create it.
    user = session.execute(
        insert(User).values(username=username)
        .on_conflict_do_update(index_elements=[User.username],
                               set_={"last_seen": func.now()})
        .returning(User)).scalar_one()
    session.commit()
    return user
