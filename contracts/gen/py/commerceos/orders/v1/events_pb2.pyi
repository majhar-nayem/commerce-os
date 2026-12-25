import datetime

from google.protobuf import timestamp_pb2 as _timestamp_pb2
from google.protobuf.internal import containers as _containers
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class OrderLine(_message.Message):
    __slots__ = ("line_no", "variant_id", "sku", "title", "quantity", "unit_price_minor", "subtotal_minor", "discount_minor", "tax_minor", "total_minor", "fulfilled_quantity", "cancelled_quantity", "returned_quantity")
    LINE_NO_FIELD_NUMBER: _ClassVar[int]
    VARIANT_ID_FIELD_NUMBER: _ClassVar[int]
    SKU_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    QUANTITY_FIELD_NUMBER: _ClassVar[int]
    UNIT_PRICE_MINOR_FIELD_NUMBER: _ClassVar[int]
    SUBTOTAL_MINOR_FIELD_NUMBER: _ClassVar[int]
    DISCOUNT_MINOR_FIELD_NUMBER: _ClassVar[int]
    TAX_MINOR_FIELD_NUMBER: _ClassVar[int]
    TOTAL_MINOR_FIELD_NUMBER: _ClassVar[int]
    FULFILLED_QUANTITY_FIELD_NUMBER: _ClassVar[int]
    CANCELLED_QUANTITY_FIELD_NUMBER: _ClassVar[int]
    RETURNED_QUANTITY_FIELD_NUMBER: _ClassVar[int]
    line_no: int
    variant_id: str
    sku: str
    title: str
    quantity: int
    unit_price_minor: int
    subtotal_minor: int
    discount_minor: int
    tax_minor: int
    total_minor: int
    fulfilled_quantity: int
    cancelled_quantity: int
    returned_quantity: int
    def __init__(self, line_no: _Optional[int] = ..., variant_id: _Optional[str] = ..., sku: _Optional[str] = ..., title: _Optional[str] = ..., quantity: _Optional[int] = ..., unit_price_minor: _Optional[int] = ..., subtotal_minor: _Optional[int] = ..., discount_minor: _Optional[int] = ..., tax_minor: _Optional[int] = ..., total_minor: _Optional[int] = ..., fulfilled_quantity: _Optional[int] = ..., cancelled_quantity: _Optional[int] = ..., returned_quantity: _Optional[int] = ...) -> None: ...

class Tender(_message.Message):
    __slots__ = ("tender_index", "kind", "payment_intent_id", "stored_value_account_id", "amount_minor", "authorised_minor", "captured_minor", "refunded_minor", "voided")
    TENDER_INDEX_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    PAYMENT_INTENT_ID_FIELD_NUMBER: _ClassVar[int]
    STORED_VALUE_ACCOUNT_ID_FIELD_NUMBER: _ClassVar[int]
    AMOUNT_MINOR_FIELD_NUMBER: _ClassVar[int]
    AUTHORISED_MINOR_FIELD_NUMBER: _ClassVar[int]
    CAPTURED_MINOR_FIELD_NUMBER: _ClassVar[int]
    REFUNDED_MINOR_FIELD_NUMBER: _ClassVar[int]
    VOIDED_FIELD_NUMBER: _ClassVar[int]
    tender_index: int
    kind: str
    payment_intent_id: str
    stored_value_account_id: str
    amount_minor: int
    authorised_minor: int
    captured_minor: int
    refunded_minor: int
    voided: bool
    def __init__(self, tender_index: _Optional[int] = ..., kind: _Optional[str] = ..., payment_intent_id: _Optional[str] = ..., stored_value_account_id: _Optional[str] = ..., amount_minor: _Optional[int] = ..., authorised_minor: _Optional[int] = ..., captured_minor: _Optional[int] = ..., refunded_minor: _Optional[int] = ..., voided: bool = ...) -> None: ...

class Order(_message.Message):
    __slots__ = ("order_id", "order_number", "merchant_id", "checkout_id", "customer_id", "currency", "quote_id", "tax_inclusive", "subtotal_minor", "discount_minor", "shipping_minor", "shipping_tax_minor", "tax_minor", "total_minor", "order_status", "payment_status", "fulfilment_status", "lines", "tenders", "reservation_id", "placed_at", "version", "fulfilment_method")
    ORDER_ID_FIELD_NUMBER: _ClassVar[int]
    ORDER_NUMBER_FIELD_NUMBER: _ClassVar[int]
    MERCHANT_ID_FIELD_NUMBER: _ClassVar[int]
    CHECKOUT_ID_FIELD_NUMBER: _ClassVar[int]
    CUSTOMER_ID_FIELD_NUMBER: _ClassVar[int]
    CURRENCY_FIELD_NUMBER: _ClassVar[int]
    QUOTE_ID_FIELD_NUMBER: _ClassVar[int]
    TAX_INCLUSIVE_FIELD_NUMBER: _ClassVar[int]
    SUBTOTAL_MINOR_FIELD_NUMBER: _ClassVar[int]
    DISCOUNT_MINOR_FIELD_NUMBER: _ClassVar[int]
    SHIPPING_MINOR_FIELD_NUMBER: _ClassVar[int]
    SHIPPING_TAX_MINOR_FIELD_NUMBER: _ClassVar[int]
    TAX_MINOR_FIELD_NUMBER: _ClassVar[int]
    TOTAL_MINOR_FIELD_NUMBER: _ClassVar[int]
    ORDER_STATUS_FIELD_NUMBER: _ClassVar[int]
    PAYMENT_STATUS_FIELD_NUMBER: _ClassVar[int]
    FULFILMENT_STATUS_FIELD_NUMBER: _ClassVar[int]
    LINES_FIELD_NUMBER: _ClassVar[int]
    TENDERS_FIELD_NUMBER: _ClassVar[int]
    RESERVATION_ID_FIELD_NUMBER: _ClassVar[int]
    PLACED_AT_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    FULFILMENT_METHOD_FIELD_NUMBER: _ClassVar[int]
    order_id: str
    order_number: str
    merchant_id: str
    checkout_id: str
    customer_id: str
    currency: str
    quote_id: str
    tax_inclusive: bool
    subtotal_minor: int
    discount_minor: int
    shipping_minor: int
    shipping_tax_minor: int
    tax_minor: int
    total_minor: int
    order_status: str
    payment_status: str
    fulfilment_status: str
    lines: _containers.RepeatedCompositeFieldContainer[OrderLine]
    tenders: _containers.RepeatedCompositeFieldContainer[Tender]
    reservation_id: str
    placed_at: _timestamp_pb2.Timestamp
    version: int
    fulfilment_method: str
    def __init__(self, order_id: _Optional[str] = ..., order_number: _Optional[str] = ..., merchant_id: _Optional[str] = ..., checkout_id: _Optional[str] = ..., customer_id: _Optional[str] = ..., currency: _Optional[str] = ..., quote_id: _Optional[str] = ..., tax_inclusive: bool = ..., subtotal_minor: _Optional[int] = ..., discount_minor: _Optional[int] = ..., shipping_minor: _Optional[int] = ..., shipping_tax_minor: _Optional[int] = ..., tax_minor: _Optional[int] = ..., total_minor: _Optional[int] = ..., order_status: _Optional[str] = ..., payment_status: _Optional[str] = ..., fulfilment_status: _Optional[str] = ..., lines: _Optional[_Iterable[_Union[OrderLine, _Mapping]]] = ..., tenders: _Optional[_Iterable[_Union[Tender, _Mapping]]] = ..., reservation_id: _Optional[str] = ..., placed_at: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., version: _Optional[int] = ..., fulfilment_method: _Optional[str] = ...) -> None: ...

class OrderPlaced(_message.Message):
    __slots__ = ("order",)
    ORDER_FIELD_NUMBER: _ClassVar[int]
    order: Order
    def __init__(self, order: _Optional[_Union[Order, _Mapping]] = ...) -> None: ...

class OrderUpdated(_message.Message):
    __slots__ = ("order",)
    ORDER_FIELD_NUMBER: _ClassVar[int]
    order: Order
    def __init__(self, order: _Optional[_Union[Order, _Mapping]] = ...) -> None: ...

class OrderCancelled(_message.Message):
    __slots__ = ("order", "reason_code")
    ORDER_FIELD_NUMBER: _ClassVar[int]
    REASON_CODE_FIELD_NUMBER: _ClassVar[int]
    order: Order
    reason_code: str
    def __init__(self, order: _Optional[_Union[Order, _Mapping]] = ..., reason_code: _Optional[str] = ...) -> None: ...

class OrderCompleted(_message.Message):
    __slots__ = ("order",)
    ORDER_FIELD_NUMBER: _ClassVar[int]
    order: Order
    def __init__(self, order: _Optional[_Union[Order, _Mapping]] = ...) -> None: ...

class ReturnLine(_message.Message):
    __slots__ = ("line_no", "quantity", "received_quantity", "restock")
    LINE_NO_FIELD_NUMBER: _ClassVar[int]
    QUANTITY_FIELD_NUMBER: _ClassVar[int]
    RECEIVED_QUANTITY_FIELD_NUMBER: _ClassVar[int]
    RESTOCK_FIELD_NUMBER: _ClassVar[int]
    line_no: int
    quantity: int
    received_quantity: int
    restock: bool
    def __init__(self, line_no: _Optional[int] = ..., quantity: _Optional[int] = ..., received_quantity: _Optional[int] = ..., restock: bool = ...) -> None: ...

class Return(_message.Message):
    __slots__ = ("return_id", "order_id", "status", "method", "resolution", "lines", "version")
    RETURN_ID_FIELD_NUMBER: _ClassVar[int]
    ORDER_ID_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    METHOD_FIELD_NUMBER: _ClassVar[int]
    RESOLUTION_FIELD_NUMBER: _ClassVar[int]
    LINES_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    return_id: str
    order_id: str
    status: str
    method: str
    resolution: str
    lines: _containers.RepeatedCompositeFieldContainer[ReturnLine]
    version: int
    def __init__(self, return_id: _Optional[str] = ..., order_id: _Optional[str] = ..., status: _Optional[str] = ..., method: _Optional[str] = ..., resolution: _Optional[str] = ..., lines: _Optional[_Iterable[_Union[ReturnLine, _Mapping]]] = ..., version: _Optional[int] = ...) -> None: ...

class ReturnRequested(_message.Message):
    __slots__ = ("return_request",)
    RETURN_REQUEST_FIELD_NUMBER: _ClassVar[int]
    return_request: Return
    def __init__(self, return_request: _Optional[_Union[Return, _Mapping]] = ...) -> None: ...

class ReturnApproved(_message.Message):
    __slots__ = ("return_request",)
    RETURN_REQUEST_FIELD_NUMBER: _ClassVar[int]
    return_request: Return
    def __init__(self, return_request: _Optional[_Union[Return, _Mapping]] = ...) -> None: ...

class ReturnRejected(_message.Message):
    __slots__ = ("return_request",)
    RETURN_REQUEST_FIELD_NUMBER: _ClassVar[int]
    return_request: Return
    def __init__(self, return_request: _Optional[_Union[Return, _Mapping]] = ...) -> None: ...

class ReturnReceived(_message.Message):
    __slots__ = ("return_request",)
    RETURN_REQUEST_FIELD_NUMBER: _ClassVar[int]
    return_request: Return
    def __init__(self, return_request: _Optional[_Union[Return, _Mapping]] = ...) -> None: ...

class ReturnClosed(_message.Message):
    __slots__ = ("return_request",)
    RETURN_REQUEST_FIELD_NUMBER: _ClassVar[int]
    return_request: Return
    def __init__(self, return_request: _Optional[_Union[Return, _Mapping]] = ...) -> None: ...

class RefundAllocation(_message.Message):
    __slots__ = ("allocation_id", "tender_index", "amount_minor", "status", "failure_code")
    ALLOCATION_ID_FIELD_NUMBER: _ClassVar[int]
    TENDER_INDEX_FIELD_NUMBER: _ClassVar[int]
    AMOUNT_MINOR_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    FAILURE_CODE_FIELD_NUMBER: _ClassVar[int]
    allocation_id: str
    tender_index: int
    amount_minor: int
    status: str
    failure_code: str
    def __init__(self, allocation_id: _Optional[str] = ..., tender_index: _Optional[int] = ..., amount_minor: _Optional[int] = ..., status: _Optional[str] = ..., failure_code: _Optional[str] = ...) -> None: ...

class OrderRefund(_message.Message):
    __slots__ = ("refund_id", "order_id", "source", "return_id", "destination", "amount_minor", "currency", "status", "requires_approval", "allocations", "idempotency_key")
    REFUND_ID_FIELD_NUMBER: _ClassVar[int]
    ORDER_ID_FIELD_NUMBER: _ClassVar[int]
    SOURCE_FIELD_NUMBER: _ClassVar[int]
    RETURN_ID_FIELD_NUMBER: _ClassVar[int]
    DESTINATION_FIELD_NUMBER: _ClassVar[int]
    AMOUNT_MINOR_FIELD_NUMBER: _ClassVar[int]
    CURRENCY_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    REQUIRES_APPROVAL_FIELD_NUMBER: _ClassVar[int]
    ALLOCATIONS_FIELD_NUMBER: _ClassVar[int]
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    refund_id: str
    order_id: str
    source: str
    return_id: str
    destination: str
    amount_minor: int
    currency: str
    status: str
    requires_approval: bool
    allocations: _containers.RepeatedCompositeFieldContainer[RefundAllocation]
    idempotency_key: str
    def __init__(self, refund_id: _Optional[str] = ..., order_id: _Optional[str] = ..., source: _Optional[str] = ..., return_id: _Optional[str] = ..., destination: _Optional[str] = ..., amount_minor: _Optional[int] = ..., currency: _Optional[str] = ..., status: _Optional[str] = ..., requires_approval: bool = ..., allocations: _Optional[_Iterable[_Union[RefundAllocation, _Mapping]]] = ..., idempotency_key: _Optional[str] = ...) -> None: ...

class OrderRefundRequested(_message.Message):
    __slots__ = ("refund",)
    REFUND_FIELD_NUMBER: _ClassVar[int]
    refund: OrderRefund
    def __init__(self, refund: _Optional[_Union[OrderRefund, _Mapping]] = ...) -> None: ...

class OrderRefundApproved(_message.Message):
    __slots__ = ("refund", "approved_by")
    REFUND_FIELD_NUMBER: _ClassVar[int]
    APPROVED_BY_FIELD_NUMBER: _ClassVar[int]
    refund: OrderRefund
    approved_by: str
    def __init__(self, refund: _Optional[_Union[OrderRefund, _Mapping]] = ..., approved_by: _Optional[str] = ...) -> None: ...

class OrderRefundRejected(_message.Message):
    __slots__ = ("refund", "rejected_by")
    REFUND_FIELD_NUMBER: _ClassVar[int]
    REJECTED_BY_FIELD_NUMBER: _ClassVar[int]
    refund: OrderRefund
    rejected_by: str
    def __init__(self, refund: _Optional[_Union[OrderRefund, _Mapping]] = ..., rejected_by: _Optional[str] = ...) -> None: ...

class OrderRefundCompleted(_message.Message):
    __slots__ = ("refund",)
    REFUND_FIELD_NUMBER: _ClassVar[int]
    refund: OrderRefund
    def __init__(self, refund: _Optional[_Union[OrderRefund, _Mapping]] = ...) -> None: ...

class OrderRefundFailed(_message.Message):
    __slots__ = ("refund",)
    REFUND_FIELD_NUMBER: _ClassVar[int]
    refund: OrderRefund
    def __init__(self, refund: _Optional[_Union[OrderRefund, _Mapping]] = ...) -> None: ...

class StoreCreditIssued(_message.Message):
    __slots__ = ("order_id", "refund_id", "customer_id", "amount_minor", "currency")
    ORDER_ID_FIELD_NUMBER: _ClassVar[int]
    REFUND_ID_FIELD_NUMBER: _ClassVar[int]
    CUSTOMER_ID_FIELD_NUMBER: _ClassVar[int]
    AMOUNT_MINOR_FIELD_NUMBER: _ClassVar[int]
    CURRENCY_FIELD_NUMBER: _ClassVar[int]
    order_id: str
    refund_id: str
    customer_id: str
    amount_minor: int
    currency: str
    def __init__(self, order_id: _Optional[str] = ..., refund_id: _Optional[str] = ..., customer_id: _Optional[str] = ..., amount_minor: _Optional[int] = ..., currency: _Optional[str] = ...) -> None: ...

class CancellationRefused(_message.Message):
    __slots__ = ("order_id", "reason_code")
    ORDER_ID_FIELD_NUMBER: _ClassVar[int]
    REASON_CODE_FIELD_NUMBER: _ClassVar[int]
    order_id: str
    reason_code: str
    def __init__(self, order_id: _Optional[str] = ..., reason_code: _Optional[str] = ...) -> None: ...

class CommandRefused(_message.Message):
    __slots__ = ("command_id", "command_type", "order_id", "reason_code", "source_id")
    COMMAND_ID_FIELD_NUMBER: _ClassVar[int]
    COMMAND_TYPE_FIELD_NUMBER: _ClassVar[int]
    ORDER_ID_FIELD_NUMBER: _ClassVar[int]
    REASON_CODE_FIELD_NUMBER: _ClassVar[int]
    SOURCE_ID_FIELD_NUMBER: _ClassVar[int]
    command_id: str
    command_type: str
    order_id: str
    reason_code: str
    source_id: str
    def __init__(self, command_id: _Optional[str] = ..., command_type: _Optional[str] = ..., order_id: _Optional[str] = ..., reason_code: _Optional[str] = ..., source_id: _Optional[str] = ...) -> None: ...
