from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from typing import ClassVar as _ClassVar, Optional as _Optional

DESCRIPTOR: _descriptor.FileDescriptor

class RequestRefund(_message.Message):
    __slots__ = ("payment_intent_id", "source_id", "attempt", "amount_minor", "currency", "reason_code", "order_id")
    PAYMENT_INTENT_ID_FIELD_NUMBER: _ClassVar[int]
    SOURCE_ID_FIELD_NUMBER: _ClassVar[int]
    ATTEMPT_FIELD_NUMBER: _ClassVar[int]
    AMOUNT_MINOR_FIELD_NUMBER: _ClassVar[int]
    CURRENCY_FIELD_NUMBER: _ClassVar[int]
    REASON_CODE_FIELD_NUMBER: _ClassVar[int]
    ORDER_ID_FIELD_NUMBER: _ClassVar[int]
    payment_intent_id: str
    source_id: str
    attempt: int
    amount_minor: int
    currency: str
    reason_code: str
    order_id: str
    def __init__(self, payment_intent_id: _Optional[str] = ..., source_id: _Optional[str] = ..., attempt: _Optional[int] = ..., amount_minor: _Optional[int] = ..., currency: _Optional[str] = ..., reason_code: _Optional[str] = ..., order_id: _Optional[str] = ...) -> None: ...

class Capture(_message.Message):
    __slots__ = ("payment_intent_id", "source_id", "attempt", "amount_minor", "currency", "final", "order_id")
    PAYMENT_INTENT_ID_FIELD_NUMBER: _ClassVar[int]
    SOURCE_ID_FIELD_NUMBER: _ClassVar[int]
    ATTEMPT_FIELD_NUMBER: _ClassVar[int]
    AMOUNT_MINOR_FIELD_NUMBER: _ClassVar[int]
    CURRENCY_FIELD_NUMBER: _ClassVar[int]
    FINAL_FIELD_NUMBER: _ClassVar[int]
    ORDER_ID_FIELD_NUMBER: _ClassVar[int]
    payment_intent_id: str
    source_id: str
    attempt: int
    amount_minor: int
    currency: str
    final: bool
    order_id: str
    def __init__(self, payment_intent_id: _Optional[str] = ..., source_id: _Optional[str] = ..., attempt: _Optional[int] = ..., amount_minor: _Optional[int] = ..., currency: _Optional[str] = ..., final: bool = ..., order_id: _Optional[str] = ...) -> None: ...

class VoidPayment(_message.Message):
    __slots__ = ("payment_intent_id", "reason_code", "order_id")
    PAYMENT_INTENT_ID_FIELD_NUMBER: _ClassVar[int]
    REASON_CODE_FIELD_NUMBER: _ClassVar[int]
    ORDER_ID_FIELD_NUMBER: _ClassVar[int]
    payment_intent_id: str
    reason_code: str
    order_id: str
    def __init__(self, payment_intent_id: _Optional[str] = ..., reason_code: _Optional[str] = ..., order_id: _Optional[str] = ...) -> None: ...
