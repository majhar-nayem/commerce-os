import datetime

from google.protobuf import timestamp_pb2 as _timestamp_pb2
from google.protobuf.internal import enum_type_wrapper as _enum_type_wrapper
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class SourceKind(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__ = ()
    SOURCE_KIND_UNSPECIFIED: _ClassVar[SourceKind]
    SOURCE_KIND_ORDERS: _ClassVar[SourceKind]
    SOURCE_KIND_PROVIDER_TRANSACTIONS: _ClassVar[SourceKind]
    SOURCE_KIND_PAYOUTS: _ClassVar[SourceKind]
    SOURCE_KIND_BANK_STATEMENT: _ClassVar[SourceKind]
SOURCE_KIND_UNSPECIFIED: SourceKind
SOURCE_KIND_ORDERS: SourceKind
SOURCE_KIND_PROVIDER_TRANSACTIONS: SourceKind
SOURCE_KIND_PAYOUTS: SourceKind
SOURCE_KIND_BANK_STATEMENT: SourceKind

class ImportCommitted(_message.Message):
    __slots__ = ("import_id", "merchant_id", "provider_account_id", "source_kind", "commit_seq", "snapshot_hash", "snapshot_uri", "rows_total", "records_created", "records_unchanged", "records_revised", "error_count", "committed_at")
    IMPORT_ID_FIELD_NUMBER: _ClassVar[int]
    MERCHANT_ID_FIELD_NUMBER: _ClassVar[int]
    PROVIDER_ACCOUNT_ID_FIELD_NUMBER: _ClassVar[int]
    SOURCE_KIND_FIELD_NUMBER: _ClassVar[int]
    COMMIT_SEQ_FIELD_NUMBER: _ClassVar[int]
    SNAPSHOT_HASH_FIELD_NUMBER: _ClassVar[int]
    SNAPSHOT_URI_FIELD_NUMBER: _ClassVar[int]
    ROWS_TOTAL_FIELD_NUMBER: _ClassVar[int]
    RECORDS_CREATED_FIELD_NUMBER: _ClassVar[int]
    RECORDS_UNCHANGED_FIELD_NUMBER: _ClassVar[int]
    RECORDS_REVISED_FIELD_NUMBER: _ClassVar[int]
    ERROR_COUNT_FIELD_NUMBER: _ClassVar[int]
    COMMITTED_AT_FIELD_NUMBER: _ClassVar[int]
    import_id: str
    merchant_id: str
    provider_account_id: str
    source_kind: SourceKind
    commit_seq: int
    snapshot_hash: str
    snapshot_uri: str
    rows_total: int
    records_created: int
    records_unchanged: int
    records_revised: int
    error_count: int
    committed_at: _timestamp_pb2.Timestamp
    def __init__(self, import_id: _Optional[str] = ..., merchant_id: _Optional[str] = ..., provider_account_id: _Optional[str] = ..., source_kind: _Optional[_Union[SourceKind, str]] = ..., commit_seq: _Optional[int] = ..., snapshot_hash: _Optional[str] = ..., snapshot_uri: _Optional[str] = ..., rows_total: _Optional[int] = ..., records_created: _Optional[int] = ..., records_unchanged: _Optional[int] = ..., records_revised: _Optional[int] = ..., error_count: _Optional[int] = ..., committed_at: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ...) -> None: ...

class ImportFailed(_message.Message):
    __slots__ = ("import_id", "merchant_id", "provider_account_id", "source_kind", "failure_code")
    IMPORT_ID_FIELD_NUMBER: _ClassVar[int]
    MERCHANT_ID_FIELD_NUMBER: _ClassVar[int]
    PROVIDER_ACCOUNT_ID_FIELD_NUMBER: _ClassVar[int]
    SOURCE_KIND_FIELD_NUMBER: _ClassVar[int]
    FAILURE_CODE_FIELD_NUMBER: _ClassVar[int]
    import_id: str
    merchant_id: str
    provider_account_id: str
    source_kind: SourceKind
    failure_code: str
    def __init__(self, import_id: _Optional[str] = ..., merchant_id: _Optional[str] = ..., provider_account_id: _Optional[str] = ..., source_kind: _Optional[_Union[SourceKind, str]] = ..., failure_code: _Optional[str] = ...) -> None: ...

class RecordRevised(_message.Message):
    __slots__ = ("record_kind", "account_id", "external_id", "previous_record_id", "record_id", "revision", "import_id", "merchant_id")
    RECORD_KIND_FIELD_NUMBER: _ClassVar[int]
    ACCOUNT_ID_FIELD_NUMBER: _ClassVar[int]
    EXTERNAL_ID_FIELD_NUMBER: _ClassVar[int]
    PREVIOUS_RECORD_ID_FIELD_NUMBER: _ClassVar[int]
    RECORD_ID_FIELD_NUMBER: _ClassVar[int]
    REVISION_FIELD_NUMBER: _ClassVar[int]
    IMPORT_ID_FIELD_NUMBER: _ClassVar[int]
    MERCHANT_ID_FIELD_NUMBER: _ClassVar[int]
    record_kind: str
    account_id: str
    external_id: str
    previous_record_id: str
    record_id: str
    revision: int
    import_id: str
    merchant_id: str
    def __init__(self, record_kind: _Optional[str] = ..., account_id: _Optional[str] = ..., external_id: _Optional[str] = ..., previous_record_id: _Optional[str] = ..., record_id: _Optional[str] = ..., revision: _Optional[int] = ..., import_id: _Optional[str] = ..., merchant_id: _Optional[str] = ...) -> None: ...
