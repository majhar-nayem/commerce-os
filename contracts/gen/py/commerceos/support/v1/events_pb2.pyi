import datetime

from google.protobuf import timestamp_pb2 as _timestamp_pb2
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class Ticket(_message.Message):
    __slots__ = ("ticket_id", "number", "channel", "status", "priority", "customer_id", "assignee_user_id", "merged_into_id", "created_at", "first_responded_at", "solved_at", "closed_at", "version")
    TICKET_ID_FIELD_NUMBER: _ClassVar[int]
    NUMBER_FIELD_NUMBER: _ClassVar[int]
    CHANNEL_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    PRIORITY_FIELD_NUMBER: _ClassVar[int]
    CUSTOMER_ID_FIELD_NUMBER: _ClassVar[int]
    ASSIGNEE_USER_ID_FIELD_NUMBER: _ClassVar[int]
    MERGED_INTO_ID_FIELD_NUMBER: _ClassVar[int]
    CREATED_AT_FIELD_NUMBER: _ClassVar[int]
    FIRST_RESPONDED_AT_FIELD_NUMBER: _ClassVar[int]
    SOLVED_AT_FIELD_NUMBER: _ClassVar[int]
    CLOSED_AT_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    ticket_id: str
    number: int
    channel: str
    status: str
    priority: str
    customer_id: str
    assignee_user_id: str
    merged_into_id: str
    created_at: _timestamp_pb2.Timestamp
    first_responded_at: _timestamp_pb2.Timestamp
    solved_at: _timestamp_pb2.Timestamp
    closed_at: _timestamp_pb2.Timestamp
    version: int
    def __init__(self, ticket_id: _Optional[str] = ..., number: _Optional[int] = ..., channel: _Optional[str] = ..., status: _Optional[str] = ..., priority: _Optional[str] = ..., customer_id: _Optional[str] = ..., assignee_user_id: _Optional[str] = ..., merged_into_id: _Optional[str] = ..., created_at: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., first_responded_at: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., solved_at: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., closed_at: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., version: _Optional[int] = ...) -> None: ...

class SlaClock(_message.Message):
    __slots__ = ("clock_id", "metric", "target_minutes", "started_at", "due_at", "breached_at")
    CLOCK_ID_FIELD_NUMBER: _ClassVar[int]
    METRIC_FIELD_NUMBER: _ClassVar[int]
    TARGET_MINUTES_FIELD_NUMBER: _ClassVar[int]
    STARTED_AT_FIELD_NUMBER: _ClassVar[int]
    DUE_AT_FIELD_NUMBER: _ClassVar[int]
    BREACHED_AT_FIELD_NUMBER: _ClassVar[int]
    clock_id: str
    metric: str
    target_minutes: int
    started_at: _timestamp_pb2.Timestamp
    due_at: _timestamp_pb2.Timestamp
    breached_at: _timestamp_pb2.Timestamp
    def __init__(self, clock_id: _Optional[str] = ..., metric: _Optional[str] = ..., target_minutes: _Optional[int] = ..., started_at: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., due_at: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., breached_at: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ...) -> None: ...

class TicketCreated(_message.Message):
    __slots__ = ("ticket",)
    TICKET_FIELD_NUMBER: _ClassVar[int]
    ticket: Ticket
    def __init__(self, ticket: _Optional[_Union[Ticket, _Mapping]] = ...) -> None: ...

class TicketMessageAdded(_message.Message):
    __slots__ = ("ticket", "message_id", "direction", "ai_drafted")
    TICKET_FIELD_NUMBER: _ClassVar[int]
    MESSAGE_ID_FIELD_NUMBER: _ClassVar[int]
    DIRECTION_FIELD_NUMBER: _ClassVar[int]
    AI_DRAFTED_FIELD_NUMBER: _ClassVar[int]
    ticket: Ticket
    message_id: str
    direction: str
    ai_drafted: bool
    def __init__(self, ticket: _Optional[_Union[Ticket, _Mapping]] = ..., message_id: _Optional[str] = ..., direction: _Optional[str] = ..., ai_drafted: bool = ...) -> None: ...

class TicketStatusChanged(_message.Message):
    __slots__ = ("ticket", "from_status")
    TICKET_FIELD_NUMBER: _ClassVar[int]
    FROM_STATUS_FIELD_NUMBER: _ClassVar[int]
    ticket: Ticket
    from_status: str
    def __init__(self, ticket: _Optional[_Union[Ticket, _Mapping]] = ..., from_status: _Optional[str] = ...) -> None: ...

class TicketAssigned(_message.Message):
    __slots__ = ("ticket",)
    TICKET_FIELD_NUMBER: _ClassVar[int]
    ticket: Ticket
    def __init__(self, ticket: _Optional[_Union[Ticket, _Mapping]] = ...) -> None: ...

class TicketLinked(_message.Message):
    __slots__ = ("ticket", "kind", "ref_id", "linked")
    TICKET_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    REF_ID_FIELD_NUMBER: _ClassVar[int]
    LINKED_FIELD_NUMBER: _ClassVar[int]
    ticket: Ticket
    kind: str
    ref_id: str
    linked: bool
    def __init__(self, ticket: _Optional[_Union[Ticket, _Mapping]] = ..., kind: _Optional[str] = ..., ref_id: _Optional[str] = ..., linked: bool = ...) -> None: ...

class TicketSolved(_message.Message):
    __slots__ = ("ticket",)
    TICKET_FIELD_NUMBER: _ClassVar[int]
    ticket: Ticket
    def __init__(self, ticket: _Optional[_Union[Ticket, _Mapping]] = ...) -> None: ...

class SlaWarning(_message.Message):
    __slots__ = ("ticket", "clock")
    TICKET_FIELD_NUMBER: _ClassVar[int]
    CLOCK_FIELD_NUMBER: _ClassVar[int]
    ticket: Ticket
    clock: SlaClock
    def __init__(self, ticket: _Optional[_Union[Ticket, _Mapping]] = ..., clock: _Optional[_Union[SlaClock, _Mapping]] = ...) -> None: ...

class SlaBreached(_message.Message):
    __slots__ = ("ticket", "clock")
    TICKET_FIELD_NUMBER: _ClassVar[int]
    CLOCK_FIELD_NUMBER: _ClassVar[int]
    ticket: Ticket
    clock: SlaClock
    def __init__(self, ticket: _Optional[_Union[Ticket, _Mapping]] = ..., clock: _Optional[_Union[SlaClock, _Mapping]] = ...) -> None: ...

class CsatReceived(_message.Message):
    __slots__ = ("ticket", "score")
    TICKET_FIELD_NUMBER: _ClassVar[int]
    SCORE_FIELD_NUMBER: _ClassVar[int]
    ticket: Ticket
    score: int
    def __init__(self, ticket: _Optional[_Union[Ticket, _Mapping]] = ..., score: _Optional[int] = ...) -> None: ...
