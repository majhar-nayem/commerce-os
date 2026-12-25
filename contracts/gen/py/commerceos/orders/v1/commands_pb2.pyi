from google.protobuf.internal import containers as _containers
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class CancelOrder(_message.Message):
    __slots__ = ("order_id", "requested_by", "reason_code")
    ORDER_ID_FIELD_NUMBER: _ClassVar[int]
    REQUESTED_BY_FIELD_NUMBER: _ClassVar[int]
    REASON_CODE_FIELD_NUMBER: _ClassVar[int]
    order_id: str
    requested_by: str
    reason_code: str
    def __init__(self, order_id: _Optional[str] = ..., requested_by: _Optional[str] = ..., reason_code: _Optional[str] = ...) -> None: ...

class CreateReturnLine(_message.Message):
    __slots__ = ("line_no", "quantity")
    LINE_NO_FIELD_NUMBER: _ClassVar[int]
    QUANTITY_FIELD_NUMBER: _ClassVar[int]
    line_no: int
    quantity: int
    def __init__(self, line_no: _Optional[int] = ..., quantity: _Optional[int] = ...) -> None: ...

class CreateReturn(_message.Message):
    __slots__ = ("order_id", "requested_by", "lines", "method", "reason")
    ORDER_ID_FIELD_NUMBER: _ClassVar[int]
    REQUESTED_BY_FIELD_NUMBER: _ClassVar[int]
    LINES_FIELD_NUMBER: _ClassVar[int]
    METHOD_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    order_id: str
    requested_by: str
    lines: _containers.RepeatedCompositeFieldContainer[CreateReturnLine]
    method: str
    reason: str
    def __init__(self, order_id: _Optional[str] = ..., requested_by: _Optional[str] = ..., lines: _Optional[_Iterable[_Union[CreateReturnLine, _Mapping]]] = ..., method: _Optional[str] = ..., reason: _Optional[str] = ...) -> None: ...

class RequestOrderRefund(_message.Message):
    __slots__ = ("order_id", "requested_by", "source_id", "amount_minor", "currency", "goodwill", "reason")
    ORDER_ID_FIELD_NUMBER: _ClassVar[int]
    REQUESTED_BY_FIELD_NUMBER: _ClassVar[int]
    SOURCE_ID_FIELD_NUMBER: _ClassVar[int]
    AMOUNT_MINOR_FIELD_NUMBER: _ClassVar[int]
    CURRENCY_FIELD_NUMBER: _ClassVar[int]
    GOODWILL_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    order_id: str
    requested_by: str
    source_id: str
    amount_minor: int
    currency: str
    goodwill: bool
    reason: str
    def __init__(self, order_id: _Optional[str] = ..., requested_by: _Optional[str] = ..., source_id: _Optional[str] = ..., amount_minor: _Optional[int] = ..., currency: _Optional[str] = ..., goodwill: bool = ..., reason: _Optional[str] = ...) -> None: ...
