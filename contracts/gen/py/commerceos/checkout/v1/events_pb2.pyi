import datetime

from google.protobuf import timestamp_pb2 as _timestamp_pb2
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class CheckoutStarted(_message.Message):
    __slots__ = ("checkout_id", "cart_ref", "cart_version", "customer_id", "currency", "quote_id", "quote_total_minor", "expires_at")
    CHECKOUT_ID_FIELD_NUMBER: _ClassVar[int]
    CART_REF_FIELD_NUMBER: _ClassVar[int]
    CART_VERSION_FIELD_NUMBER: _ClassVar[int]
    CUSTOMER_ID_FIELD_NUMBER: _ClassVar[int]
    CURRENCY_FIELD_NUMBER: _ClassVar[int]
    QUOTE_ID_FIELD_NUMBER: _ClassVar[int]
    QUOTE_TOTAL_MINOR_FIELD_NUMBER: _ClassVar[int]
    EXPIRES_AT_FIELD_NUMBER: _ClassVar[int]
    checkout_id: str
    cart_ref: str
    cart_version: int
    customer_id: str
    currency: str
    quote_id: str
    quote_total_minor: int
    expires_at: _timestamp_pb2.Timestamp
    def __init__(self, checkout_id: _Optional[str] = ..., cart_ref: _Optional[str] = ..., cart_version: _Optional[int] = ..., customer_id: _Optional[str] = ..., currency: _Optional[str] = ..., quote_id: _Optional[str] = ..., quote_total_minor: _Optional[int] = ..., expires_at: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ...) -> None: ...

class CheckoutStepCompleted(_message.Message):
    __slots__ = ("checkout_id", "cart_ref", "step", "attempts", "covers_total")
    CHECKOUT_ID_FIELD_NUMBER: _ClassVar[int]
    CART_REF_FIELD_NUMBER: _ClassVar[int]
    STEP_FIELD_NUMBER: _ClassVar[int]
    ATTEMPTS_FIELD_NUMBER: _ClassVar[int]
    COVERS_TOTAL_FIELD_NUMBER: _ClassVar[int]
    checkout_id: str
    cart_ref: str
    step: str
    attempts: int
    covers_total: bool
    def __init__(self, checkout_id: _Optional[str] = ..., cart_ref: _Optional[str] = ..., step: _Optional[str] = ..., attempts: _Optional[int] = ..., covers_total: bool = ...) -> None: ...

class CheckoutCompleted(_message.Message):
    __slots__ = ("checkout_id", "cart_ref", "order_id", "currency", "quote_total_minor", "stored_value_minor", "provider_amount_minor", "payment_intent_id", "placed_at")
    CHECKOUT_ID_FIELD_NUMBER: _ClassVar[int]
    CART_REF_FIELD_NUMBER: _ClassVar[int]
    ORDER_ID_FIELD_NUMBER: _ClassVar[int]
    CURRENCY_FIELD_NUMBER: _ClassVar[int]
    QUOTE_TOTAL_MINOR_FIELD_NUMBER: _ClassVar[int]
    STORED_VALUE_MINOR_FIELD_NUMBER: _ClassVar[int]
    PROVIDER_AMOUNT_MINOR_FIELD_NUMBER: _ClassVar[int]
    PAYMENT_INTENT_ID_FIELD_NUMBER: _ClassVar[int]
    PLACED_AT_FIELD_NUMBER: _ClassVar[int]
    checkout_id: str
    cart_ref: str
    order_id: str
    currency: str
    quote_total_minor: int
    stored_value_minor: int
    provider_amount_minor: int
    payment_intent_id: str
    placed_at: _timestamp_pb2.Timestamp
    def __init__(self, checkout_id: _Optional[str] = ..., cart_ref: _Optional[str] = ..., order_id: _Optional[str] = ..., currency: _Optional[str] = ..., quote_total_minor: _Optional[int] = ..., stored_value_minor: _Optional[int] = ..., provider_amount_minor: _Optional[int] = ..., payment_intent_id: _Optional[str] = ..., placed_at: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ...) -> None: ...

class CheckoutAbandoned(_message.Message):
    __slots__ = ("checkout_id", "cart_ref", "from_status")
    CHECKOUT_ID_FIELD_NUMBER: _ClassVar[int]
    CART_REF_FIELD_NUMBER: _ClassVar[int]
    FROM_STATUS_FIELD_NUMBER: _ClassVar[int]
    checkout_id: str
    cart_ref: str
    from_status: str
    def __init__(self, checkout_id: _Optional[str] = ..., cart_ref: _Optional[str] = ..., from_status: _Optional[str] = ...) -> None: ...

class CheckoutFailed(_message.Message):
    __slots__ = ("checkout_id", "cart_ref", "reason_code", "step")
    CHECKOUT_ID_FIELD_NUMBER: _ClassVar[int]
    CART_REF_FIELD_NUMBER: _ClassVar[int]
    REASON_CODE_FIELD_NUMBER: _ClassVar[int]
    STEP_FIELD_NUMBER: _ClassVar[int]
    checkout_id: str
    cart_ref: str
    reason_code: str
    step: str
    def __init__(self, checkout_id: _Optional[str] = ..., cart_ref: _Optional[str] = ..., reason_code: _Optional[str] = ..., step: _Optional[str] = ...) -> None: ...

class CheckoutExpired(_message.Message):
    __slots__ = ("checkout_id", "cart_ref", "from_status", "payment_status_seen")
    CHECKOUT_ID_FIELD_NUMBER: _ClassVar[int]
    CART_REF_FIELD_NUMBER: _ClassVar[int]
    FROM_STATUS_FIELD_NUMBER: _ClassVar[int]
    PAYMENT_STATUS_SEEN_FIELD_NUMBER: _ClassVar[int]
    checkout_id: str
    cart_ref: str
    from_status: str
    payment_status_seen: str
    def __init__(self, checkout_id: _Optional[str] = ..., cart_ref: _Optional[str] = ..., from_status: _Optional[str] = ..., payment_status_seen: _Optional[str] = ...) -> None: ...
