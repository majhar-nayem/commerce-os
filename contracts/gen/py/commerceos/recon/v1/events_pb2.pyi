import datetime

from google.protobuf import timestamp_pb2 as _timestamp_pb2
from google.protobuf.internal import enum_type_wrapper as _enum_type_wrapper
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class RunMode(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__ = ()
    RUN_MODE_UNSPECIFIED: _ClassVar[RunMode]
    RUN_MODE_LIVE: _ClassVar[RunMode]
    RUN_MODE_WHAT_IF: _ClassVar[RunMode]
RUN_MODE_UNSPECIFIED: RunMode
RUN_MODE_LIVE: RunMode
RUN_MODE_WHAT_IF: RunMode

class RunCounts(_message.Message):
    __slots__ = ("items_total", "matched", "matched_with_variance", "proposed", "unmatched", "duplicate", "excluded", "findings")
    ITEMS_TOTAL_FIELD_NUMBER: _ClassVar[int]
    MATCHED_FIELD_NUMBER: _ClassVar[int]
    MATCHED_WITH_VARIANCE_FIELD_NUMBER: _ClassVar[int]
    PROPOSED_FIELD_NUMBER: _ClassVar[int]
    UNMATCHED_FIELD_NUMBER: _ClassVar[int]
    DUPLICATE_FIELD_NUMBER: _ClassVar[int]
    EXCLUDED_FIELD_NUMBER: _ClassVar[int]
    FINDINGS_FIELD_NUMBER: _ClassVar[int]
    items_total: int
    matched: int
    matched_with_variance: int
    proposed: int
    unmatched: int
    duplicate: int
    excluded: int
    findings: int
    def __init__(self, items_total: _Optional[int] = ..., matched: _Optional[int] = ..., matched_with_variance: _Optional[int] = ..., proposed: _Optional[int] = ..., unmatched: _Optional[int] = ..., duplicate: _Optional[int] = ..., excluded: _Optional[int] = ..., findings: _Optional[int] = ...) -> None: ...

class RunCompleted(_message.Message):
    __slots__ = ("run_id", "scope_id", "merchant_id", "mode", "fingerprint", "result_hash", "open_items_hash", "findings_uri", "findings_hash", "counts", "input_commit_watermark", "engine_version", "as_of", "completed_at", "facts_uri", "facts_hash")
    RUN_ID_FIELD_NUMBER: _ClassVar[int]
    SCOPE_ID_FIELD_NUMBER: _ClassVar[int]
    MERCHANT_ID_FIELD_NUMBER: _ClassVar[int]
    MODE_FIELD_NUMBER: _ClassVar[int]
    FINGERPRINT_FIELD_NUMBER: _ClassVar[int]
    RESULT_HASH_FIELD_NUMBER: _ClassVar[int]
    OPEN_ITEMS_HASH_FIELD_NUMBER: _ClassVar[int]
    FINDINGS_URI_FIELD_NUMBER: _ClassVar[int]
    FINDINGS_HASH_FIELD_NUMBER: _ClassVar[int]
    COUNTS_FIELD_NUMBER: _ClassVar[int]
    INPUT_COMMIT_WATERMARK_FIELD_NUMBER: _ClassVar[int]
    ENGINE_VERSION_FIELD_NUMBER: _ClassVar[int]
    AS_OF_FIELD_NUMBER: _ClassVar[int]
    COMPLETED_AT_FIELD_NUMBER: _ClassVar[int]
    FACTS_URI_FIELD_NUMBER: _ClassVar[int]
    FACTS_HASH_FIELD_NUMBER: _ClassVar[int]
    run_id: str
    scope_id: str
    merchant_id: str
    mode: RunMode
    fingerprint: str
    result_hash: str
    open_items_hash: str
    findings_uri: str
    findings_hash: str
    counts: RunCounts
    input_commit_watermark: int
    engine_version: str
    as_of: _timestamp_pb2.Timestamp
    completed_at: _timestamp_pb2.Timestamp
    facts_uri: str
    facts_hash: str
    def __init__(self, run_id: _Optional[str] = ..., scope_id: _Optional[str] = ..., merchant_id: _Optional[str] = ..., mode: _Optional[_Union[RunMode, str]] = ..., fingerprint: _Optional[str] = ..., result_hash: _Optional[str] = ..., open_items_hash: _Optional[str] = ..., findings_uri: _Optional[str] = ..., findings_hash: _Optional[str] = ..., counts: _Optional[_Union[RunCounts, _Mapping]] = ..., input_commit_watermark: _Optional[int] = ..., engine_version: _Optional[str] = ..., as_of: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., completed_at: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., facts_uri: _Optional[str] = ..., facts_hash: _Optional[str] = ...) -> None: ...

class RunFailed(_message.Message):
    __slots__ = ("run_id", "scope_id", "merchant_id", "failure_code", "attempt", "failed_at")
    RUN_ID_FIELD_NUMBER: _ClassVar[int]
    SCOPE_ID_FIELD_NUMBER: _ClassVar[int]
    MERCHANT_ID_FIELD_NUMBER: _ClassVar[int]
    FAILURE_CODE_FIELD_NUMBER: _ClassVar[int]
    ATTEMPT_FIELD_NUMBER: _ClassVar[int]
    FAILED_AT_FIELD_NUMBER: _ClassVar[int]
    run_id: str
    scope_id: str
    merchant_id: str
    failure_code: str
    attempt: int
    failed_at: _timestamp_pb2.Timestamp
    def __init__(self, run_id: _Optional[str] = ..., scope_id: _Optional[str] = ..., merchant_id: _Optional[str] = ..., failure_code: _Optional[str] = ..., attempt: _Optional[int] = ..., failed_at: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ...) -> None: ...
