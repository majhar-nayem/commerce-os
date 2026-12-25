import datetime

from google.protobuf import timestamp_pb2 as _timestamp_pb2
from google.protobuf.internal import containers as _containers
from google.protobuf.internal import enum_type_wrapper as _enum_type_wrapper
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class ProductStatus(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__ = ()
    PRODUCT_STATUS_UNSPECIFIED: _ClassVar[ProductStatus]
    PRODUCT_STATUS_DRAFT: _ClassVar[ProductStatus]
    PRODUCT_STATUS_SCHEDULED: _ClassVar[ProductStatus]
    PRODUCT_STATUS_PUBLISHED: _ClassVar[ProductStatus]
    PRODUCT_STATUS_ARCHIVED: _ClassVar[ProductStatus]

class VariantStatus(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__ = ()
    VARIANT_STATUS_UNSPECIFIED: _ClassVar[VariantStatus]
    VARIANT_STATUS_ACTIVE: _ClassVar[VariantStatus]
    VARIANT_STATUS_ARCHIVED: _ClassVar[VariantStatus]
PRODUCT_STATUS_UNSPECIFIED: ProductStatus
PRODUCT_STATUS_DRAFT: ProductStatus
PRODUCT_STATUS_SCHEDULED: ProductStatus
PRODUCT_STATUS_PUBLISHED: ProductStatus
PRODUCT_STATUS_ARCHIVED: ProductStatus
VARIANT_STATUS_UNSPECIFIED: VariantStatus
VARIANT_STATUS_ACTIVE: VariantStatus
VARIANT_STATUS_ARCHIVED: VariantStatus

class Variant(_message.Message):
    __slots__ = ("variant_id", "sku", "option_values", "status", "tax_class", "weight_grams", "barcode")
    VARIANT_ID_FIELD_NUMBER: _ClassVar[int]
    SKU_FIELD_NUMBER: _ClassVar[int]
    OPTION_VALUES_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    TAX_CLASS_FIELD_NUMBER: _ClassVar[int]
    WEIGHT_GRAMS_FIELD_NUMBER: _ClassVar[int]
    BARCODE_FIELD_NUMBER: _ClassVar[int]
    variant_id: str
    sku: str
    option_values: _containers.RepeatedScalarFieldContainer[str]
    status: VariantStatus
    tax_class: str
    weight_grams: int
    barcode: str
    def __init__(self, variant_id: _Optional[str] = ..., sku: _Optional[str] = ..., option_values: _Optional[_Iterable[str]] = ..., status: _Optional[_Union[VariantStatus, str]] = ..., tax_class: _Optional[str] = ..., weight_grams: _Optional[int] = ..., barcode: _Optional[str] = ...) -> None: ...

class Media(_message.Message):
    __slots__ = ("media_id", "variant_id", "object_key", "content_type", "alt_text", "position")
    MEDIA_ID_FIELD_NUMBER: _ClassVar[int]
    VARIANT_ID_FIELD_NUMBER: _ClassVar[int]
    OBJECT_KEY_FIELD_NUMBER: _ClassVar[int]
    CONTENT_TYPE_FIELD_NUMBER: _ClassVar[int]
    ALT_TEXT_FIELD_NUMBER: _ClassVar[int]
    POSITION_FIELD_NUMBER: _ClassVar[int]
    media_id: str
    variant_id: str
    object_key: str
    content_type: str
    alt_text: str
    position: int
    def __init__(self, media_id: _Optional[str] = ..., variant_id: _Optional[str] = ..., object_key: _Optional[str] = ..., content_type: _Optional[str] = ..., alt_text: _Optional[str] = ..., position: _Optional[int] = ...) -> None: ...

class Category(_message.Message):
    __slots__ = ("category_id", "path", "name")
    CATEGORY_ID_FIELD_NUMBER: _ClassVar[int]
    PATH_FIELD_NUMBER: _ClassVar[int]
    NAME_FIELD_NUMBER: _ClassVar[int]
    category_id: str
    path: str
    name: str
    def __init__(self, category_id: _Optional[str] = ..., path: _Optional[str] = ..., name: _Optional[str] = ...) -> None: ...

class Product(_message.Message):
    __slots__ = ("product_id", "merchant_id", "version", "handle", "title", "description", "status", "publish_at", "attributes_json", "seo_json", "options", "variants", "media", "categories", "updated_at")
    PRODUCT_ID_FIELD_NUMBER: _ClassVar[int]
    MERCHANT_ID_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    HANDLE_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    DESCRIPTION_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    PUBLISH_AT_FIELD_NUMBER: _ClassVar[int]
    ATTRIBUTES_JSON_FIELD_NUMBER: _ClassVar[int]
    SEO_JSON_FIELD_NUMBER: _ClassVar[int]
    OPTIONS_FIELD_NUMBER: _ClassVar[int]
    VARIANTS_FIELD_NUMBER: _ClassVar[int]
    MEDIA_FIELD_NUMBER: _ClassVar[int]
    CATEGORIES_FIELD_NUMBER: _ClassVar[int]
    UPDATED_AT_FIELD_NUMBER: _ClassVar[int]
    product_id: str
    merchant_id: str
    version: int
    handle: str
    title: str
    description: str
    status: ProductStatus
    publish_at: _timestamp_pb2.Timestamp
    attributes_json: str
    seo_json: str
    options: _containers.RepeatedScalarFieldContainer[str]
    variants: _containers.RepeatedCompositeFieldContainer[Variant]
    media: _containers.RepeatedCompositeFieldContainer[Media]
    categories: _containers.RepeatedCompositeFieldContainer[Category]
    updated_at: _timestamp_pb2.Timestamp
    def __init__(self, product_id: _Optional[str] = ..., merchant_id: _Optional[str] = ..., version: _Optional[int] = ..., handle: _Optional[str] = ..., title: _Optional[str] = ..., description: _Optional[str] = ..., status: _Optional[_Union[ProductStatus, str]] = ..., publish_at: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., attributes_json: _Optional[str] = ..., seo_json: _Optional[str] = ..., options: _Optional[_Iterable[str]] = ..., variants: _Optional[_Iterable[_Union[Variant, _Mapping]]] = ..., media: _Optional[_Iterable[_Union[Media, _Mapping]]] = ..., categories: _Optional[_Iterable[_Union[Category, _Mapping]]] = ..., updated_at: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ...) -> None: ...

class ProductUpdated(_message.Message):
    __slots__ = ("product",)
    PRODUCT_FIELD_NUMBER: _ClassVar[int]
    product: Product
    def __init__(self, product: _Optional[_Union[Product, _Mapping]] = ...) -> None: ...

class ProductPublished(_message.Message):
    __slots__ = ("product",)
    PRODUCT_FIELD_NUMBER: _ClassVar[int]
    product: Product
    def __init__(self, product: _Optional[_Union[Product, _Mapping]] = ...) -> None: ...

class ProductArchived(_message.Message):
    __slots__ = ("product",)
    PRODUCT_FIELD_NUMBER: _ClassVar[int]
    product: Product
    def __init__(self, product: _Optional[_Union[Product, _Mapping]] = ...) -> None: ...

class VariantCreated(_message.Message):
    __slots__ = ("product", "variant_id")
    PRODUCT_FIELD_NUMBER: _ClassVar[int]
    VARIANT_ID_FIELD_NUMBER: _ClassVar[int]
    product: Product
    variant_id: str
    def __init__(self, product: _Optional[_Union[Product, _Mapping]] = ..., variant_id: _Optional[str] = ...) -> None: ...

class VariantArchived(_message.Message):
    __slots__ = ("product", "variant_id")
    PRODUCT_FIELD_NUMBER: _ClassVar[int]
    VARIANT_ID_FIELD_NUMBER: _ClassVar[int]
    product: Product
    variant_id: str
    def __init__(self, product: _Optional[_Union[Product, _Mapping]] = ..., variant_id: _Optional[str] = ...) -> None: ...
