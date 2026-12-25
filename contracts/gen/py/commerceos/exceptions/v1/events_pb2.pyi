import datetime

from google.protobuf import timestamp_pb2 as _timestamp_pb2
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class ExceptionOpened(_message.Message):
    __slots__ = ("exception_id", "merchant_id", "scope_id", "fingerprint", "type", "severity", "amount_minor", "currency", "run_id", "opened_at")
    EXCEPTION_ID_FIELD_NUMBER: _ClassVar[int]
    MERCHANT_ID_FIELD_NUMBER: _ClassVar[int]
    SCOPE_ID_FIELD_NUMBER: _ClassVar[int]
    FINGERPRINT_FIELD_NUMBER: _ClassVar[int]
    TYPE_FIELD_NUMBER: _ClassVar[int]
    SEVERITY_FIELD_NUMBER: _ClassVar[int]
    AMOUNT_MINOR_FIELD_NUMBER: _ClassVar[int]
    CURRENCY_FIELD_NUMBER: _ClassVar[int]
    RUN_ID_FIELD_NUMBER: _ClassVar[int]
    OPENED_AT_FIELD_NUMBER: _ClassVar[int]
    exception_id: str
    merchant_id: str
    scope_id: str
    fingerprint: str
    type: str
    severity: str
    amount_minor: int
    currency: str
    run_id: str
    opened_at: _timestamp_pb2.Timestamp
    def __init__(self, exception_id: _Optional[str] = ..., merchant_id: _Optional[str] = ..., scope_id: _Optional[str] = ..., fingerprint: _Optional[str] = ..., type: _Optional[str] = ..., severity: _Optional[str] = ..., amount_minor: _Optional[int] = ..., currency: _Optional[str] = ..., run_id: _Optional[str] = ..., opened_at: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ...) -> None: ...

class ExceptionOccurred(_message.Message):
    __slots__ = ("exception_id", "merchant_id", "run_id", "severity", "amount_minor", "currency", "age_days")
    EXCEPTION_ID_FIELD_NUMBER: _ClassVar[int]
    MERCHANT_ID_FIELD_NUMBER: _ClassVar[int]
    RUN_ID_FIELD_NUMBER: _ClassVar[int]
    SEVERITY_FIELD_NUMBER: _ClassVar[int]
    AMOUNT_MINOR_FIELD_NUMBER: _ClassVar[int]
    CURRENCY_FIELD_NUMBER: _ClassVar[int]
    AGE_DAYS_FIELD_NUMBER: _ClassVar[int]
    exception_id: str
    merchant_id: str
    run_id: str
    severity: str
    amount_minor: int
    currency: str
    age_days: int
    def __init__(self, exception_id: _Optional[str] = ..., merchant_id: _Optional[str] = ..., run_id: _Optional[str] = ..., severity: _Optional[str] = ..., amount_minor: _Optional[int] = ..., currency: _Optional[str] = ..., age_days: _Optional[int] = ...) -> None: ...

class ExceptionReopened(_message.Message):
    __slots__ = ("exception_id", "merchant_id", "cause", "run_id", "amount_minor", "currency", "severity")
    EXCEPTION_ID_FIELD_NUMBER: _ClassVar[int]
    MERCHANT_ID_FIELD_NUMBER: _ClassVar[int]
    CAUSE_FIELD_NUMBER: _ClassVar[int]
    RUN_ID_FIELD_NUMBER: _ClassVar[int]
    AMOUNT_MINOR_FIELD_NUMBER: _ClassVar[int]
    CURRENCY_FIELD_NUMBER: _ClassVar[int]
    SEVERITY_FIELD_NUMBER: _ClassVar[int]
    exception_id: str
    merchant_id: str
    cause: str
    run_id: str
    amount_minor: int
    currency: str
    severity: str
    def __init__(self, exception_id: _Optional[str] = ..., merchant_id: _Optional[str] = ..., cause: _Optional[str] = ..., run_id: _Optional[str] = ..., amount_minor: _Optional[int] = ..., currency: _Optional[str] = ..., severity: _Optional[str] = ...) -> None: ...

class ExceptionAssigned(_message.Message):
    __slots__ = ("exception_id", "merchant_id", "assignee_user_id")
    EXCEPTION_ID_FIELD_NUMBER: _ClassVar[int]
    MERCHANT_ID_FIELD_NUMBER: _ClassVar[int]
    ASSIGNEE_USER_ID_FIELD_NUMBER: _ClassVar[int]
    exception_id: str
    merchant_id: str
    assignee_user_id: str
    def __init__(self, exception_id: _Optional[str] = ..., merchant_id: _Optional[str] = ..., assignee_user_id: _Optional[str] = ...) -> None: ...

class ExceptionResolved(_message.Message):
    __slots__ = ("exception_id", "merchant_id", "closed_reason", "run_id", "resolution_id")
    EXCEPTION_ID_FIELD_NUMBER: _ClassVar[int]
    MERCHANT_ID_FIELD_NUMBER: _ClassVar[int]
    CLOSED_REASON_FIELD_NUMBER: _ClassVar[int]
    RUN_ID_FIELD_NUMBER: _ClassVar[int]
    RESOLUTION_ID_FIELD_NUMBER: _ClassVar[int]
    exception_id: str
    merchant_id: str
    closed_reason: str
    run_id: str
    resolution_id: str
    def __init__(self, exception_id: _Optional[str] = ..., merchant_id: _Optional[str] = ..., closed_reason: _Optional[str] = ..., run_id: _Optional[str] = ..., resolution_id: _Optional[str] = ...) -> None: ...

class ExceptionDismissed(_message.Message):
    __slots__ = ("exception_id", "merchant_id", "resolution_id", "suppressed_until")
    EXCEPTION_ID_FIELD_NUMBER: _ClassVar[int]
    MERCHANT_ID_FIELD_NUMBER: _ClassVar[int]
    RESOLUTION_ID_FIELD_NUMBER: _ClassVar[int]
    SUPPRESSED_UNTIL_FIELD_NUMBER: _ClassVar[int]
    exception_id: str
    merchant_id: str
    resolution_id: str
    suppressed_until: _timestamp_pb2.Timestamp
    def __init__(self, exception_id: _Optional[str] = ..., merchant_id: _Optional[str] = ..., resolution_id: _Optional[str] = ..., suppressed_until: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ...) -> None: ...

class FindingsSynced(_message.Message):
    __slots__ = ("run_id", "scope_id", "merchant_id", "findings", "opened", "occurred", "reopened", "auto_resolved", "suppressed", "resolutions_applied", "resolutions_failed")
    RUN_ID_FIELD_NUMBER: _ClassVar[int]
    SCOPE_ID_FIELD_NUMBER: _ClassVar[int]
    MERCHANT_ID_FIELD_NUMBER: _ClassVar[int]
    FINDINGS_FIELD_NUMBER: _ClassVar[int]
    OPENED_FIELD_NUMBER: _ClassVar[int]
    OCCURRED_FIELD_NUMBER: _ClassVar[int]
    REOPENED_FIELD_NUMBER: _ClassVar[int]
    AUTO_RESOLVED_FIELD_NUMBER: _ClassVar[int]
    SUPPRESSED_FIELD_NUMBER: _ClassVar[int]
    RESOLUTIONS_APPLIED_FIELD_NUMBER: _ClassVar[int]
    RESOLUTIONS_FAILED_FIELD_NUMBER: _ClassVar[int]
    run_id: str
    scope_id: str
    merchant_id: str
    findings: int
    opened: int
    occurred: int
    reopened: int
    auto_resolved: int
    suppressed: int
    resolutions_applied: int
    resolutions_failed: int
    def __init__(self, run_id: _Optional[str] = ..., scope_id: _Optional[str] = ..., merchant_id: _Optional[str] = ..., findings: _Optional[int] = ..., opened: _Optional[int] = ..., occurred: _Optional[int] = ..., reopened: _Optional[int] = ..., auto_resolved: _Optional[int] = ..., suppressed: _Optional[int] = ..., resolutions_applied: _Optional[int] = ..., resolutions_failed: _Optional[int] = ...) -> None: ...

class ResolutionProposed(_message.Message):
    __slots__ = ("resolution_id", "exception_id", "merchant_id", "kind", "requires_approval", "proposed_by", "suggested_by")
    RESOLUTION_ID_FIELD_NUMBER: _ClassVar[int]
    EXCEPTION_ID_FIELD_NUMBER: _ClassVar[int]
    MERCHANT_ID_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    REQUIRES_APPROVAL_FIELD_NUMBER: _ClassVar[int]
    PROPOSED_BY_FIELD_NUMBER: _ClassVar[int]
    SUGGESTED_BY_FIELD_NUMBER: _ClassVar[int]
    resolution_id: str
    exception_id: str
    merchant_id: str
    kind: str
    requires_approval: bool
    proposed_by: str
    suggested_by: str
    def __init__(self, resolution_id: _Optional[str] = ..., exception_id: _Optional[str] = ..., merchant_id: _Optional[str] = ..., kind: _Optional[str] = ..., requires_approval: bool = ..., proposed_by: _Optional[str] = ..., suggested_by: _Optional[str] = ...) -> None: ...

class ResolutionApproved(_message.Message):
    __slots__ = ("resolution_id", "exception_id", "merchant_id", "approved_by")
    RESOLUTION_ID_FIELD_NUMBER: _ClassVar[int]
    EXCEPTION_ID_FIELD_NUMBER: _ClassVar[int]
    MERCHANT_ID_FIELD_NUMBER: _ClassVar[int]
    APPROVED_BY_FIELD_NUMBER: _ClassVar[int]
    resolution_id: str
    exception_id: str
    merchant_id: str
    approved_by: str
    def __init__(self, resolution_id: _Optional[str] = ..., exception_id: _Optional[str] = ..., merchant_id: _Optional[str] = ..., approved_by: _Optional[str] = ...) -> None: ...

class ResolutionRejected(_message.Message):
    __slots__ = ("resolution_id", "exception_id", "merchant_id", "rejected_by", "withdrawn")
    RESOLUTION_ID_FIELD_NUMBER: _ClassVar[int]
    EXCEPTION_ID_FIELD_NUMBER: _ClassVar[int]
    MERCHANT_ID_FIELD_NUMBER: _ClassVar[int]
    REJECTED_BY_FIELD_NUMBER: _ClassVar[int]
    WITHDRAWN_FIELD_NUMBER: _ClassVar[int]
    resolution_id: str
    exception_id: str
    merchant_id: str
    rejected_by: str
    withdrawn: bool
    def __init__(self, resolution_id: _Optional[str] = ..., exception_id: _Optional[str] = ..., merchant_id: _Optional[str] = ..., rejected_by: _Optional[str] = ..., withdrawn: bool = ...) -> None: ...

class ResolutionApplying(_message.Message):
    __slots__ = ("resolution_id", "exception_id", "merchant_id", "kind", "saga_deadline")
    RESOLUTION_ID_FIELD_NUMBER: _ClassVar[int]
    EXCEPTION_ID_FIELD_NUMBER: _ClassVar[int]
    MERCHANT_ID_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    SAGA_DEADLINE_FIELD_NUMBER: _ClassVar[int]
    resolution_id: str
    exception_id: str
    merchant_id: str
    kind: str
    saga_deadline: _timestamp_pb2.Timestamp
    def __init__(self, resolution_id: _Optional[str] = ..., exception_id: _Optional[str] = ..., merchant_id: _Optional[str] = ..., kind: _Optional[str] = ..., saga_deadline: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ...) -> None: ...

class ResolutionFailed(_message.Message):
    __slots__ = ("resolution_id", "exception_id", "merchant_id", "failure_code")
    RESOLUTION_ID_FIELD_NUMBER: _ClassVar[int]
    EXCEPTION_ID_FIELD_NUMBER: _ClassVar[int]
    MERCHANT_ID_FIELD_NUMBER: _ClassVar[int]
    FAILURE_CODE_FIELD_NUMBER: _ClassVar[int]
    resolution_id: str
    exception_id: str
    merchant_id: str
    failure_code: str
    def __init__(self, resolution_id: _Optional[str] = ..., exception_id: _Optional[str] = ..., merchant_id: _Optional[str] = ..., failure_code: _Optional[str] = ...) -> None: ...
