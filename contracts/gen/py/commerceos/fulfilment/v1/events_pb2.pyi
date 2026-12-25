import datetime

from google.protobuf import timestamp_pb2 as _timestamp_pb2
from google.protobuf.internal import containers as _containers
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class Line(_message.Message):
    __slots__ = ("order_line_no", "variant_id", "quantity")
    ORDER_LINE_NO_FIELD_NUMBER: _ClassVar[int]
    VARIANT_ID_FIELD_NUMBER: _ClassVar[int]
    QUANTITY_FIELD_NUMBER: _ClassVar[int]
    order_line_no: int
    variant_id: str
    quantity: int
    def __init__(self, order_line_no: _Optional[int] = ..., variant_id: _Optional[str] = ..., quantity: _Optional[int] = ...) -> None: ...

class FulfilmentOrder(_message.Message):
    __slots__ = ("fulfilment_order_id", "order_id", "location_id", "method", "status", "lines", "version")
    FULFILMENT_ORDER_ID_FIELD_NUMBER: _ClassVar[int]
    ORDER_ID_FIELD_NUMBER: _ClassVar[int]
    LOCATION_ID_FIELD_NUMBER: _ClassVar[int]
    METHOD_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    LINES_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    fulfilment_order_id: str
    order_id: str
    location_id: str
    method: str
    status: str
    lines: _containers.RepeatedCompositeFieldContainer[Line]
    version: int
    def __init__(self, fulfilment_order_id: _Optional[str] = ..., order_id: _Optional[str] = ..., location_id: _Optional[str] = ..., method: _Optional[str] = ..., status: _Optional[str] = ..., lines: _Optional[_Iterable[_Union[Line, _Mapping]]] = ..., version: _Optional[int] = ...) -> None: ...

class Shipment(_message.Message):
    __slots__ = ("shipment_id", "fulfilment_order_id", "order_id", "carrier", "service", "tracking_number", "status", "lines", "shipped_at", "delivered_at", "version")
    SHIPMENT_ID_FIELD_NUMBER: _ClassVar[int]
    FULFILMENT_ORDER_ID_FIELD_NUMBER: _ClassVar[int]
    ORDER_ID_FIELD_NUMBER: _ClassVar[int]
    CARRIER_FIELD_NUMBER: _ClassVar[int]
    SERVICE_FIELD_NUMBER: _ClassVar[int]
    TRACKING_NUMBER_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    LINES_FIELD_NUMBER: _ClassVar[int]
    SHIPPED_AT_FIELD_NUMBER: _ClassVar[int]
    DELIVERED_AT_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    shipment_id: str
    fulfilment_order_id: str
    order_id: str
    carrier: str
    service: str
    tracking_number: str
    status: str
    lines: _containers.RepeatedCompositeFieldContainer[Line]
    shipped_at: _timestamp_pb2.Timestamp
    delivered_at: _timestamp_pb2.Timestamp
    version: int
    def __init__(self, shipment_id: _Optional[str] = ..., fulfilment_order_id: _Optional[str] = ..., order_id: _Optional[str] = ..., carrier: _Optional[str] = ..., service: _Optional[str] = ..., tracking_number: _Optional[str] = ..., status: _Optional[str] = ..., lines: _Optional[_Iterable[_Union[Line, _Mapping]]] = ..., shipped_at: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., delivered_at: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., version: _Optional[int] = ...) -> None: ...

class Pickup(_message.Message):
    __slots__ = ("pickup_id", "fulfilment_order_id", "order_id", "status", "lines", "ready_at", "collect_by", "collected_at")
    PICKUP_ID_FIELD_NUMBER: _ClassVar[int]
    FULFILMENT_ORDER_ID_FIELD_NUMBER: _ClassVar[int]
    ORDER_ID_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    LINES_FIELD_NUMBER: _ClassVar[int]
    READY_AT_FIELD_NUMBER: _ClassVar[int]
    COLLECT_BY_FIELD_NUMBER: _ClassVar[int]
    COLLECTED_AT_FIELD_NUMBER: _ClassVar[int]
    pickup_id: str
    fulfilment_order_id: str
    order_id: str
    status: str
    lines: _containers.RepeatedCompositeFieldContainer[Line]
    ready_at: _timestamp_pb2.Timestamp
    collect_by: _timestamp_pb2.Timestamp
    collected_at: _timestamp_pb2.Timestamp
    def __init__(self, pickup_id: _Optional[str] = ..., fulfilment_order_id: _Optional[str] = ..., order_id: _Optional[str] = ..., status: _Optional[str] = ..., lines: _Optional[_Iterable[_Union[Line, _Mapping]]] = ..., ready_at: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., collect_by: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., collected_at: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ...) -> None: ...

class FulfilmentOrderCreated(_message.Message):
    __slots__ = ("fulfilment_order",)
    FULFILMENT_ORDER_FIELD_NUMBER: _ClassVar[int]
    fulfilment_order: FulfilmentOrder
    def __init__(self, fulfilment_order: _Optional[_Union[FulfilmentOrder, _Mapping]] = ...) -> None: ...

class FulfilmentOrderCancelled(_message.Message):
    __slots__ = ("fulfilment_order",)
    FULFILMENT_ORDER_FIELD_NUMBER: _ClassVar[int]
    fulfilment_order: FulfilmentOrder
    def __init__(self, fulfilment_order: _Optional[_Union[FulfilmentOrder, _Mapping]] = ...) -> None: ...

class ShipmentShipped(_message.Message):
    __slots__ = ("shipment",)
    SHIPMENT_FIELD_NUMBER: _ClassVar[int]
    shipment: Shipment
    def __init__(self, shipment: _Optional[_Union[Shipment, _Mapping]] = ...) -> None: ...

class ShipmentDelivered(_message.Message):
    __slots__ = ("shipment",)
    SHIPMENT_FIELD_NUMBER: _ClassVar[int]
    shipment: Shipment
    def __init__(self, shipment: _Optional[_Union[Shipment, _Mapping]] = ...) -> None: ...

class ShipmentException(_message.Message):
    __slots__ = ("shipment", "reason_code")
    SHIPMENT_FIELD_NUMBER: _ClassVar[int]
    REASON_CODE_FIELD_NUMBER: _ClassVar[int]
    shipment: Shipment
    reason_code: str
    def __init__(self, shipment: _Optional[_Union[Shipment, _Mapping]] = ..., reason_code: _Optional[str] = ...) -> None: ...

class PickupReady(_message.Message):
    __slots__ = ("pickup",)
    PICKUP_FIELD_NUMBER: _ClassVar[int]
    pickup: Pickup
    def __init__(self, pickup: _Optional[_Union[Pickup, _Mapping]] = ...) -> None: ...

class PickupCollected(_message.Message):
    __slots__ = ("pickup",)
    PICKUP_FIELD_NUMBER: _ClassVar[int]
    pickup: Pickup
    def __init__(self, pickup: _Optional[_Union[Pickup, _Mapping]] = ...) -> None: ...

class PickupExpired(_message.Message):
    __slots__ = ("pickup",)
    PICKUP_FIELD_NUMBER: _ClassVar[int]
    pickup: Pickup
    def __init__(self, pickup: _Optional[_Union[Pickup, _Mapping]] = ...) -> None: ...
