import datetime

from google.protobuf import timestamp_pb2 as _timestamp_pb2
from google.protobuf.internal import containers as _containers
from google.protobuf.internal import enum_type_wrapper as _enum_type_wrapper
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class ReservationStatus(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__ = ()
    RESERVATION_STATUS_UNSPECIFIED: _ClassVar[ReservationStatus]
    RESERVATION_STATUS_HELD: _ClassVar[ReservationStatus]
    RESERVATION_STATUS_CONFIRMED: _ClassVar[ReservationStatus]
    RESERVATION_STATUS_RELEASED: _ClassVar[ReservationStatus]
    RESERVATION_STATUS_EXPIRED: _ClassVar[ReservationStatus]
    RESERVATION_STATUS_FULFILLED: _ClassVar[ReservationStatus]

class ReleaseReason(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__ = ()
    RELEASE_REASON_UNSPECIFIED: _ClassVar[ReleaseReason]
    RELEASE_REASON_RELEASED: _ClassVar[ReleaseReason]
    RELEASE_REASON_ORDER_CANCELLED: _ClassVar[ReleaseReason]

class MovementKind(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__ = ()
    MOVEMENT_KIND_UNSPECIFIED: _ClassVar[MovementKind]
    MOVEMENT_KIND_RECEIVE: _ClassVar[MovementKind]
    MOVEMENT_KIND_ADJUST: _ClassVar[MovementKind]
    MOVEMENT_KIND_RETURN_RESTOCK: _ClassVar[MovementKind]
    MOVEMENT_KIND_TRANSFER_OUT: _ClassVar[MovementKind]
    MOVEMENT_KIND_TRANSFER_IN: _ClassVar[MovementKind]
RESERVATION_STATUS_UNSPECIFIED: ReservationStatus
RESERVATION_STATUS_HELD: ReservationStatus
RESERVATION_STATUS_CONFIRMED: ReservationStatus
RESERVATION_STATUS_RELEASED: ReservationStatus
RESERVATION_STATUS_EXPIRED: ReservationStatus
RESERVATION_STATUS_FULFILLED: ReservationStatus
RELEASE_REASON_UNSPECIFIED: ReleaseReason
RELEASE_REASON_RELEASED: ReleaseReason
RELEASE_REASON_ORDER_CANCELLED: ReleaseReason
MOVEMENT_KIND_UNSPECIFIED: MovementKind
MOVEMENT_KIND_RECEIVE: MovementKind
MOVEMENT_KIND_ADJUST: MovementKind
MOVEMENT_KIND_RETURN_RESTOCK: MovementKind
MOVEMENT_KIND_TRANSFER_OUT: MovementKind
MOVEMENT_KIND_TRANSFER_IN: MovementKind

class StockLevel(_message.Message):
    __slots__ = ("stock_item_id", "variant_id", "location_id", "on_hand", "reserved", "backorder_limit", "available", "version", "updated_at")
    STOCK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    VARIANT_ID_FIELD_NUMBER: _ClassVar[int]
    LOCATION_ID_FIELD_NUMBER: _ClassVar[int]
    ON_HAND_FIELD_NUMBER: _ClassVar[int]
    RESERVED_FIELD_NUMBER: _ClassVar[int]
    BACKORDER_LIMIT_FIELD_NUMBER: _ClassVar[int]
    AVAILABLE_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    UPDATED_AT_FIELD_NUMBER: _ClassVar[int]
    stock_item_id: str
    variant_id: str
    location_id: str
    on_hand: int
    reserved: int
    backorder_limit: int
    available: int
    version: int
    updated_at: _timestamp_pb2.Timestamp
    def __init__(self, stock_item_id: _Optional[str] = ..., variant_id: _Optional[str] = ..., location_id: _Optional[str] = ..., on_hand: _Optional[int] = ..., reserved: _Optional[int] = ..., backorder_limit: _Optional[int] = ..., available: _Optional[int] = ..., version: _Optional[int] = ..., updated_at: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ...) -> None: ...

class ReservationLine(_message.Message):
    __slots__ = ("stock_item_id", "variant_id", "location_id", "quantity")
    STOCK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    VARIANT_ID_FIELD_NUMBER: _ClassVar[int]
    LOCATION_ID_FIELD_NUMBER: _ClassVar[int]
    QUANTITY_FIELD_NUMBER: _ClassVar[int]
    stock_item_id: str
    variant_id: str
    location_id: str
    quantity: int
    def __init__(self, stock_item_id: _Optional[str] = ..., variant_id: _Optional[str] = ..., location_id: _Optional[str] = ..., quantity: _Optional[int] = ...) -> None: ...

class Reservation(_message.Message):
    __slots__ = ("reservation_id", "owner", "status", "order_id", "expires_at", "lines")
    RESERVATION_ID_FIELD_NUMBER: _ClassVar[int]
    OWNER_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    ORDER_ID_FIELD_NUMBER: _ClassVar[int]
    EXPIRES_AT_FIELD_NUMBER: _ClassVar[int]
    LINES_FIELD_NUMBER: _ClassVar[int]
    reservation_id: str
    owner: str
    status: ReservationStatus
    order_id: str
    expires_at: _timestamp_pb2.Timestamp
    lines: _containers.RepeatedCompositeFieldContainer[ReservationLine]
    def __init__(self, reservation_id: _Optional[str] = ..., owner: _Optional[str] = ..., status: _Optional[_Union[ReservationStatus, str]] = ..., order_id: _Optional[str] = ..., expires_at: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., lines: _Optional[_Iterable[_Union[ReservationLine, _Mapping]]] = ...) -> None: ...

class StockReserved(_message.Message):
    __slots__ = ("reservation", "levels")
    RESERVATION_FIELD_NUMBER: _ClassVar[int]
    LEVELS_FIELD_NUMBER: _ClassVar[int]
    reservation: Reservation
    levels: _containers.RepeatedCompositeFieldContainer[StockLevel]
    def __init__(self, reservation: _Optional[_Union[Reservation, _Mapping]] = ..., levels: _Optional[_Iterable[_Union[StockLevel, _Mapping]]] = ...) -> None: ...

class ReservationConfirmed(_message.Message):
    __slots__ = ("reservation",)
    RESERVATION_FIELD_NUMBER: _ClassVar[int]
    reservation: Reservation
    def __init__(self, reservation: _Optional[_Union[Reservation, _Mapping]] = ...) -> None: ...

class ReservationReleased(_message.Message):
    __slots__ = ("reservation", "levels", "reason")
    RESERVATION_FIELD_NUMBER: _ClassVar[int]
    LEVELS_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    reservation: Reservation
    levels: _containers.RepeatedCompositeFieldContainer[StockLevel]
    reason: ReleaseReason
    def __init__(self, reservation: _Optional[_Union[Reservation, _Mapping]] = ..., levels: _Optional[_Iterable[_Union[StockLevel, _Mapping]]] = ..., reason: _Optional[_Union[ReleaseReason, str]] = ...) -> None: ...

class ReservationExpired(_message.Message):
    __slots__ = ("reservation", "levels")
    RESERVATION_FIELD_NUMBER: _ClassVar[int]
    LEVELS_FIELD_NUMBER: _ClassVar[int]
    reservation: Reservation
    levels: _containers.RepeatedCompositeFieldContainer[StockLevel]
    def __init__(self, reservation: _Optional[_Union[Reservation, _Mapping]] = ..., levels: _Optional[_Iterable[_Union[StockLevel, _Mapping]]] = ...) -> None: ...

class StockShipped(_message.Message):
    __slots__ = ("reservation", "shipment_ref", "shipped", "levels")
    RESERVATION_FIELD_NUMBER: _ClassVar[int]
    SHIPMENT_REF_FIELD_NUMBER: _ClassVar[int]
    SHIPPED_FIELD_NUMBER: _ClassVar[int]
    LEVELS_FIELD_NUMBER: _ClassVar[int]
    reservation: Reservation
    shipment_ref: str
    shipped: _containers.RepeatedCompositeFieldContainer[ReservationLine]
    levels: _containers.RepeatedCompositeFieldContainer[StockLevel]
    def __init__(self, reservation: _Optional[_Union[Reservation, _Mapping]] = ..., shipment_ref: _Optional[str] = ..., shipped: _Optional[_Iterable[_Union[ReservationLine, _Mapping]]] = ..., levels: _Optional[_Iterable[_Union[StockLevel, _Mapping]]] = ...) -> None: ...

class StockAdjusted(_message.Message):
    __slots__ = ("movement_id", "kind", "quantity", "reference", "reason", "actor", "level")
    MOVEMENT_ID_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    QUANTITY_FIELD_NUMBER: _ClassVar[int]
    REFERENCE_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    ACTOR_FIELD_NUMBER: _ClassVar[int]
    LEVEL_FIELD_NUMBER: _ClassVar[int]
    movement_id: str
    kind: MovementKind
    quantity: int
    reference: str
    reason: str
    actor: str
    level: StockLevel
    def __init__(self, movement_id: _Optional[str] = ..., kind: _Optional[_Union[MovementKind, str]] = ..., quantity: _Optional[int] = ..., reference: _Optional[str] = ..., reason: _Optional[str] = ..., actor: _Optional[str] = ..., level: _Optional[_Union[StockLevel, _Mapping]] = ...) -> None: ...

class StockLow(_message.Message):
    __slots__ = ("level", "threshold")
    LEVEL_FIELD_NUMBER: _ClassVar[int]
    THRESHOLD_FIELD_NUMBER: _ClassVar[int]
    level: StockLevel
    threshold: int
    def __init__(self, level: _Optional[_Union[StockLevel, _Mapping]] = ..., threshold: _Optional[int] = ...) -> None: ...

class StockAvailabilityChanged(_message.Message):
    __slots__ = ("level", "in_stock")
    LEVEL_FIELD_NUMBER: _ClassVar[int]
    IN_STOCK_FIELD_NUMBER: _ClassVar[int]
    level: StockLevel
    in_stock: bool
    def __init__(self, level: _Optional[_Union[StockLevel, _Mapping]] = ..., in_stock: bool = ...) -> None: ...
