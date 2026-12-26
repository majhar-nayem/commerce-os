import datetime

from google.protobuf import timestamp_pb2 as _timestamp_pb2
from google.protobuf.internal import containers as _containers
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class VariantPrice(_message.Message):
    __slots__ = ("variant_id", "amount_minor", "compare_at_minor")
    VARIANT_ID_FIELD_NUMBER: _ClassVar[int]
    AMOUNT_MINOR_FIELD_NUMBER: _ClassVar[int]
    COMPARE_AT_MINOR_FIELD_NUMBER: _ClassVar[int]
    variant_id: str
    amount_minor: int
    compare_at_minor: int
    def __init__(self, variant_id: _Optional[str] = ..., amount_minor: _Optional[int] = ..., compare_at_minor: _Optional[int] = ...) -> None: ...

class PriceListVersionActivated(_message.Message):
    __slots__ = ("price_list_id", "version_id", "currency", "prices_include_tax", "valid_from", "valid_until", "superseded_version_id", "prices", "priority", "customer_group_id")
    PRICE_LIST_ID_FIELD_NUMBER: _ClassVar[int]
    VERSION_ID_FIELD_NUMBER: _ClassVar[int]
    CURRENCY_FIELD_NUMBER: _ClassVar[int]
    PRICES_INCLUDE_TAX_FIELD_NUMBER: _ClassVar[int]
    VALID_FROM_FIELD_NUMBER: _ClassVar[int]
    VALID_UNTIL_FIELD_NUMBER: _ClassVar[int]
    SUPERSEDED_VERSION_ID_FIELD_NUMBER: _ClassVar[int]
    PRICES_FIELD_NUMBER: _ClassVar[int]
    PRIORITY_FIELD_NUMBER: _ClassVar[int]
    CUSTOMER_GROUP_ID_FIELD_NUMBER: _ClassVar[int]
    price_list_id: str
    version_id: str
    currency: str
    prices_include_tax: bool
    valid_from: _timestamp_pb2.Timestamp
    valid_until: _timestamp_pb2.Timestamp
    superseded_version_id: str
    prices: _containers.RepeatedCompositeFieldContainer[VariantPrice]
    priority: int
    customer_group_id: str
    def __init__(self, price_list_id: _Optional[str] = ..., version_id: _Optional[str] = ..., currency: _Optional[str] = ..., prices_include_tax: bool = ..., valid_from: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., valid_until: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., superseded_version_id: _Optional[str] = ..., prices: _Optional[_Iterable[_Union[VariantPrice, _Mapping]]] = ..., priority: _Optional[int] = ..., customer_group_id: _Optional[str] = ...) -> None: ...

class PromotionActivated(_message.Message):
    __slots__ = ("promotion_id", "version_id", "kind", "scope", "stacking_class", "priority", "valid_from", "valid_until", "superseded_version_id")
    PROMOTION_ID_FIELD_NUMBER: _ClassVar[int]
    VERSION_ID_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    STACKING_CLASS_FIELD_NUMBER: _ClassVar[int]
    PRIORITY_FIELD_NUMBER: _ClassVar[int]
    VALID_FROM_FIELD_NUMBER: _ClassVar[int]
    VALID_UNTIL_FIELD_NUMBER: _ClassVar[int]
    SUPERSEDED_VERSION_ID_FIELD_NUMBER: _ClassVar[int]
    promotion_id: str
    version_id: str
    kind: str
    scope: str
    stacking_class: str
    priority: int
    valid_from: _timestamp_pb2.Timestamp
    valid_until: _timestamp_pb2.Timestamp
    superseded_version_id: str
    def __init__(self, promotion_id: _Optional[str] = ..., version_id: _Optional[str] = ..., kind: _Optional[str] = ..., scope: _Optional[str] = ..., stacking_class: _Optional[str] = ..., priority: _Optional[int] = ..., valid_from: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., valid_until: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., superseded_version_id: _Optional[str] = ...) -> None: ...

class PromotionDeactivated(_message.Message):
    __slots__ = ("promotion_id", "version_id", "reason")
    PROMOTION_ID_FIELD_NUMBER: _ClassVar[int]
    VERSION_ID_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    promotion_id: str
    version_id: str
    reason: str
    def __init__(self, promotion_id: _Optional[str] = ..., version_id: _Optional[str] = ..., reason: _Optional[str] = ...) -> None: ...

class TaxRate(_message.Message):
    __slots__ = ("tax_class", "rate", "applies_to_shipping")
    TAX_CLASS_FIELD_NUMBER: _ClassVar[int]
    RATE_FIELD_NUMBER: _ClassVar[int]
    APPLIES_TO_SHIPPING_FIELD_NUMBER: _ClassVar[int]
    tax_class: str
    rate: str
    applies_to_shipping: bool
    def __init__(self, tax_class: _Optional[str] = ..., rate: _Optional[str] = ..., applies_to_shipping: bool = ...) -> None: ...

class TaxRuleVersionActivated(_message.Message):
    __slots__ = ("tax_region_id", "version_id", "country", "subdivision", "valid_from", "valid_until", "superseded_version_id", "rates")
    TAX_REGION_ID_FIELD_NUMBER: _ClassVar[int]
    VERSION_ID_FIELD_NUMBER: _ClassVar[int]
    COUNTRY_FIELD_NUMBER: _ClassVar[int]
    SUBDIVISION_FIELD_NUMBER: _ClassVar[int]
    VALID_FROM_FIELD_NUMBER: _ClassVar[int]
    VALID_UNTIL_FIELD_NUMBER: _ClassVar[int]
    SUPERSEDED_VERSION_ID_FIELD_NUMBER: _ClassVar[int]
    RATES_FIELD_NUMBER: _ClassVar[int]
    tax_region_id: str
    version_id: str
    country: str
    subdivision: str
    valid_from: _timestamp_pb2.Timestamp
    valid_until: _timestamp_pb2.Timestamp
    superseded_version_id: str
    rates: _containers.RepeatedCompositeFieldContainer[TaxRate]
    def __init__(self, tax_region_id: _Optional[str] = ..., version_id: _Optional[str] = ..., country: _Optional[str] = ..., subdivision: _Optional[str] = ..., valid_from: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., valid_until: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., superseded_version_id: _Optional[str] = ..., rates: _Optional[_Iterable[_Union[TaxRate, _Mapping]]] = ...) -> None: ...

class DiscountCodeRedemption(_message.Message):
    __slots__ = ("redemption_id", "promotion_id", "code_id", "checkout_id", "order_id", "customer_id")
    REDEMPTION_ID_FIELD_NUMBER: _ClassVar[int]
    PROMOTION_ID_FIELD_NUMBER: _ClassVar[int]
    CODE_ID_FIELD_NUMBER: _ClassVar[int]
    CHECKOUT_ID_FIELD_NUMBER: _ClassVar[int]
    ORDER_ID_FIELD_NUMBER: _ClassVar[int]
    CUSTOMER_ID_FIELD_NUMBER: _ClassVar[int]
    redemption_id: str
    promotion_id: str
    code_id: str
    checkout_id: str
    order_id: str
    customer_id: str
    def __init__(self, redemption_id: _Optional[str] = ..., promotion_id: _Optional[str] = ..., code_id: _Optional[str] = ..., checkout_id: _Optional[str] = ..., order_id: _Optional[str] = ..., customer_id: _Optional[str] = ...) -> None: ...

class StoredValueMovement(_message.Message):
    __slots__ = ("account_id", "entry_id", "account_kind", "currency", "amount_minor", "balance_after_minor", "source_kind", "source_id", "order_id", "customer_id")
    ACCOUNT_ID_FIELD_NUMBER: _ClassVar[int]
    ENTRY_ID_FIELD_NUMBER: _ClassVar[int]
    ACCOUNT_KIND_FIELD_NUMBER: _ClassVar[int]
    CURRENCY_FIELD_NUMBER: _ClassVar[int]
    AMOUNT_MINOR_FIELD_NUMBER: _ClassVar[int]
    BALANCE_AFTER_MINOR_FIELD_NUMBER: _ClassVar[int]
    SOURCE_KIND_FIELD_NUMBER: _ClassVar[int]
    SOURCE_ID_FIELD_NUMBER: _ClassVar[int]
    ORDER_ID_FIELD_NUMBER: _ClassVar[int]
    CUSTOMER_ID_FIELD_NUMBER: _ClassVar[int]
    account_id: str
    entry_id: str
    account_kind: str
    currency: str
    amount_minor: int
    balance_after_minor: int
    source_kind: str
    source_id: str
    order_id: str
    customer_id: str
    def __init__(self, account_id: _Optional[str] = ..., entry_id: _Optional[str] = ..., account_kind: _Optional[str] = ..., currency: _Optional[str] = ..., amount_minor: _Optional[int] = ..., balance_after_minor: _Optional[int] = ..., source_kind: _Optional[str] = ..., source_id: _Optional[str] = ..., order_id: _Optional[str] = ..., customer_id: _Optional[str] = ...) -> None: ...
