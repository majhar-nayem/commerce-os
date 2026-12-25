import datetime

from google.protobuf import timestamp_pb2 as _timestamp_pb2
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class Payment(_message.Message):
    __slots__ = ("payment_intent_id", "checkout_id", "order_id", "provider_account_id", "provider_intent_id", "currency", "amount_minor", "authorised_minor", "captured_minor", "refunded_minor", "status", "capture_method", "version")
    PAYMENT_INTENT_ID_FIELD_NUMBER: _ClassVar[int]
    CHECKOUT_ID_FIELD_NUMBER: _ClassVar[int]
    ORDER_ID_FIELD_NUMBER: _ClassVar[int]
    PROVIDER_ACCOUNT_ID_FIELD_NUMBER: _ClassVar[int]
    PROVIDER_INTENT_ID_FIELD_NUMBER: _ClassVar[int]
    CURRENCY_FIELD_NUMBER: _ClassVar[int]
    AMOUNT_MINOR_FIELD_NUMBER: _ClassVar[int]
    AUTHORISED_MINOR_FIELD_NUMBER: _ClassVar[int]
    CAPTURED_MINOR_FIELD_NUMBER: _ClassVar[int]
    REFUNDED_MINOR_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    CAPTURE_METHOD_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    payment_intent_id: str
    checkout_id: str
    order_id: str
    provider_account_id: str
    provider_intent_id: str
    currency: str
    amount_minor: int
    authorised_minor: int
    captured_minor: int
    refunded_minor: int
    status: str
    capture_method: str
    version: int
    def __init__(self, payment_intent_id: _Optional[str] = ..., checkout_id: _Optional[str] = ..., order_id: _Optional[str] = ..., provider_account_id: _Optional[str] = ..., provider_intent_id: _Optional[str] = ..., currency: _Optional[str] = ..., amount_minor: _Optional[int] = ..., authorised_minor: _Optional[int] = ..., captured_minor: _Optional[int] = ..., refunded_minor: _Optional[int] = ..., status: _Optional[str] = ..., capture_method: _Optional[str] = ..., version: _Optional[int] = ...) -> None: ...

class PaymentIntentCreated(_message.Message):
    __slots__ = ("payment",)
    PAYMENT_FIELD_NUMBER: _ClassVar[int]
    payment: Payment
    def __init__(self, payment: _Optional[_Union[Payment, _Mapping]] = ...) -> None: ...

class PaymentActionRequired(_message.Message):
    __slots__ = ("payment",)
    PAYMENT_FIELD_NUMBER: _ClassVar[int]
    payment: Payment
    def __init__(self, payment: _Optional[_Union[Payment, _Mapping]] = ...) -> None: ...

class PaymentAuthorised(_message.Message):
    __slots__ = ("payment",)
    PAYMENT_FIELD_NUMBER: _ClassVar[int]
    payment: Payment
    def __init__(self, payment: _Optional[_Union[Payment, _Mapping]] = ...) -> None: ...

class PaymentFailed(_message.Message):
    __slots__ = ("payment", "failure_code", "terminal")
    PAYMENT_FIELD_NUMBER: _ClassVar[int]
    FAILURE_CODE_FIELD_NUMBER: _ClassVar[int]
    TERMINAL_FIELD_NUMBER: _ClassVar[int]
    payment: Payment
    failure_code: str
    terminal: bool
    def __init__(self, payment: _Optional[_Union[Payment, _Mapping]] = ..., failure_code: _Optional[str] = ..., terminal: bool = ...) -> None: ...

class PaymentCaptured(_message.Message):
    __slots__ = ("payment", "amount_minor", "capture_id", "source_id", "captured_at")
    PAYMENT_FIELD_NUMBER: _ClassVar[int]
    AMOUNT_MINOR_FIELD_NUMBER: _ClassVar[int]
    CAPTURE_ID_FIELD_NUMBER: _ClassVar[int]
    SOURCE_ID_FIELD_NUMBER: _ClassVar[int]
    CAPTURED_AT_FIELD_NUMBER: _ClassVar[int]
    payment: Payment
    amount_minor: int
    capture_id: str
    source_id: str
    captured_at: _timestamp_pb2.Timestamp
    def __init__(self, payment: _Optional[_Union[Payment, _Mapping]] = ..., amount_minor: _Optional[int] = ..., capture_id: _Optional[str] = ..., source_id: _Optional[str] = ..., captured_at: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ...) -> None: ...

class CaptureFailed(_message.Message):
    __slots__ = ("payment", "capture_id", "source_id", "attempt", "amount_minor", "reason_code")
    PAYMENT_FIELD_NUMBER: _ClassVar[int]
    CAPTURE_ID_FIELD_NUMBER: _ClassVar[int]
    SOURCE_ID_FIELD_NUMBER: _ClassVar[int]
    ATTEMPT_FIELD_NUMBER: _ClassVar[int]
    AMOUNT_MINOR_FIELD_NUMBER: _ClassVar[int]
    REASON_CODE_FIELD_NUMBER: _ClassVar[int]
    payment: Payment
    capture_id: str
    source_id: str
    attempt: int
    amount_minor: int
    reason_code: str
    def __init__(self, payment: _Optional[_Union[Payment, _Mapping]] = ..., capture_id: _Optional[str] = ..., source_id: _Optional[str] = ..., attempt: _Optional[int] = ..., amount_minor: _Optional[int] = ..., reason_code: _Optional[str] = ...) -> None: ...

class CaptureOutcomeUnknown(_message.Message):
    __slots__ = ("payment", "capture_id", "source_id", "attempt", "amount_minor")
    PAYMENT_FIELD_NUMBER: _ClassVar[int]
    CAPTURE_ID_FIELD_NUMBER: _ClassVar[int]
    SOURCE_ID_FIELD_NUMBER: _ClassVar[int]
    ATTEMPT_FIELD_NUMBER: _ClassVar[int]
    AMOUNT_MINOR_FIELD_NUMBER: _ClassVar[int]
    payment: Payment
    capture_id: str
    source_id: str
    attempt: int
    amount_minor: int
    def __init__(self, payment: _Optional[_Union[Payment, _Mapping]] = ..., capture_id: _Optional[str] = ..., source_id: _Optional[str] = ..., attempt: _Optional[int] = ..., amount_minor: _Optional[int] = ...) -> None: ...

class PaymentVoided(_message.Message):
    __slots__ = ("payment", "reason_code")
    PAYMENT_FIELD_NUMBER: _ClassVar[int]
    REASON_CODE_FIELD_NUMBER: _ClassVar[int]
    payment: Payment
    reason_code: str
    def __init__(self, payment: _Optional[_Union[Payment, _Mapping]] = ..., reason_code: _Optional[str] = ...) -> None: ...

class Refund(_message.Message):
    __slots__ = ("refund_id", "requester", "source_id", "attempt", "amount_minor", "reason_code", "provider_refund_id")
    REFUND_ID_FIELD_NUMBER: _ClassVar[int]
    REQUESTER_FIELD_NUMBER: _ClassVar[int]
    SOURCE_ID_FIELD_NUMBER: _ClassVar[int]
    ATTEMPT_FIELD_NUMBER: _ClassVar[int]
    AMOUNT_MINOR_FIELD_NUMBER: _ClassVar[int]
    REASON_CODE_FIELD_NUMBER: _ClassVar[int]
    PROVIDER_REFUND_ID_FIELD_NUMBER: _ClassVar[int]
    refund_id: str
    requester: str
    source_id: str
    attempt: int
    amount_minor: int
    reason_code: str
    provider_refund_id: str
    def __init__(self, refund_id: _Optional[str] = ..., requester: _Optional[str] = ..., source_id: _Optional[str] = ..., attempt: _Optional[int] = ..., amount_minor: _Optional[int] = ..., reason_code: _Optional[str] = ..., provider_refund_id: _Optional[str] = ...) -> None: ...

class RefundSucceeded(_message.Message):
    __slots__ = ("payment", "refund")
    PAYMENT_FIELD_NUMBER: _ClassVar[int]
    REFUND_FIELD_NUMBER: _ClassVar[int]
    payment: Payment
    refund: Refund
    def __init__(self, payment: _Optional[_Union[Payment, _Mapping]] = ..., refund: _Optional[_Union[Refund, _Mapping]] = ...) -> None: ...

class RefundFailed(_message.Message):
    __slots__ = ("payment", "refund", "failure_code")
    PAYMENT_FIELD_NUMBER: _ClassVar[int]
    REFUND_FIELD_NUMBER: _ClassVar[int]
    FAILURE_CODE_FIELD_NUMBER: _ClassVar[int]
    payment: Payment
    refund: Refund
    failure_code: str
    def __init__(self, payment: _Optional[_Union[Payment, _Mapping]] = ..., refund: _Optional[_Union[Refund, _Mapping]] = ..., failure_code: _Optional[str] = ...) -> None: ...

class RefundOutcomeUnknown(_message.Message):
    __slots__ = ("payment", "refund")
    PAYMENT_FIELD_NUMBER: _ClassVar[int]
    REFUND_FIELD_NUMBER: _ClassVar[int]
    payment: Payment
    refund: Refund
    def __init__(self, payment: _Optional[_Union[Payment, _Mapping]] = ..., refund: _Optional[_Union[Refund, _Mapping]] = ...) -> None: ...

class PaymentOrphaned(_message.Message):
    __slots__ = ("payment",)
    PAYMENT_FIELD_NUMBER: _ClassVar[int]
    payment: Payment
    def __init__(self, payment: _Optional[_Union[Payment, _Mapping]] = ...) -> None: ...
