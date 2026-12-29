/**
 * The four native Qoblex column maps, as text, so `first-load:qoblex-snapshot` can write them beside the files it produces and the manifest it writes can
 * name them. They are the maps the CSV path has always used (tests/first-load/fixtures/qoblex-native/maps/): a test pins each constant byte for byte to its
 * fixture file, so the API snapshot and the CSV path cannot read the same facts through different rules. Do not edit one without the other.
 */

export const QOBLEX_STOCK_ON_HAND_MAP = `{
  "formatVersion": 1,
  "source": "qoblex",
  "datasets": {
    "products": {
      "rowsAboveHeader": 1,
      "expectedHeaders": [
        "Product",
        "Sku",
        "Barcode",
        "State",
        "Brand",
        "Product Type",
        "Supplier",
        "Updated At",
        "Moving Average Cost",
        "Purchase Price",
        "Wholesale Price",
        "Retail Price",
        "Retail Compare Price",
        "Wholesale Compare Price",
        "Total Cost",
        "Quantity",
        "Allocated Quantity",
        "Available Quantity",
        "Incoming Quantity",
        "Buffer Quantity",
        "On Back Order Quantity",
        "Location Is Deleted",
        "Quantity",
        "Allocated Quantity",
        "Available Quantity",
        "Incoming Quantity",
        "Buffer Quantity",
        "Alert Level",
        "Location Is Deleted",
        "Quantity",
        "Allocated Quantity",
        "Available Quantity",
        "Incoming Quantity",
        "Buffer Quantity",
        "Alert Level",
        "Location Is Deleted",
        "Quantity",
        "Allocated Quantity",
        "Available Quantity",
        "Incoming Quantity",
        "Buffer Quantity",
        "Alert Level",
        "Location Is Deleted",
        "Quantity",
        "Allocated Quantity",
        "Available Quantity",
        "Incoming Quantity",
        "Buffer Quantity",
        "Alert Level",
        "Location Is Deleted",
        "Quantity",
        "Allocated Quantity",
        "Available Quantity",
        "Incoming Quantity",
        "Buffer Quantity",
        "Alert Level"
      ],
      "columns": {
        "sku": "Sku",
        "name": "Product",
        "type": "Product Type",
        "barcode": "Barcode",
        "lifecycleStatus": "State"
      },
      "valueMaps": {
        "type": {
          "simple": "SIMPLE",
          "variable": "VARIANT",
          "kit": "KIT",
          "bom": "BOM",
          "non-inventory": "NON_INVENTORY"
        },
        "lifecycleStatus": {
          "Active": "ACTIVE",
          "Inactive": "EOL",
          "Archived": "DRAFT"
        }
      },
      "rowSelect": {
        "column": "State",
        "keep": [
          "Active",
          "Inactive",
          "Archived"
        ],
        "skip": [
          "Deleted"
        ]
      },
      "nameColumn": "Product",
      "nonStock": {
        "column": "Product Type",
        "value": "non-inventory"
      },
      "ghostRows": {
        "column": "Product Type",
        "ghost": "Unknown",
        "quantityColumn": "Quantity"
      }
    },
    "stock-lots": {
      "rowsAboveHeader": 1,
      "expectedHeaders": [
        "Product",
        "Sku",
        "Barcode",
        "State",
        "Brand",
        "Product Type",
        "Supplier",
        "Updated At",
        "Moving Average Cost",
        "Purchase Price",
        "Wholesale Price",
        "Retail Price",
        "Retail Compare Price",
        "Wholesale Compare Price",
        "Total Cost",
        "Quantity",
        "Allocated Quantity",
        "Available Quantity",
        "Incoming Quantity",
        "Buffer Quantity",
        "On Back Order Quantity",
        "Location Is Deleted",
        "Quantity",
        "Allocated Quantity",
        "Available Quantity",
        "Incoming Quantity",
        "Buffer Quantity",
        "Alert Level",
        "Location Is Deleted",
        "Quantity",
        "Allocated Quantity",
        "Available Quantity",
        "Incoming Quantity",
        "Buffer Quantity",
        "Alert Level",
        "Location Is Deleted",
        "Quantity",
        "Allocated Quantity",
        "Available Quantity",
        "Incoming Quantity",
        "Buffer Quantity",
        "Alert Level",
        "Location Is Deleted",
        "Quantity",
        "Allocated Quantity",
        "Available Quantity",
        "Incoming Quantity",
        "Buffer Quantity",
        "Alert Level",
        "Location Is Deleted",
        "Quantity",
        "Allocated Quantity",
        "Available Quantity",
        "Incoming Quantity",
        "Buffer Quantity",
        "Alert Level"
      ],
      "columns": {
        "sku": "Sku",
        "unitCost": "Moving Average Cost"
      },
      "constants": {
        "currency": "GBP"
      },
      "rowSelect": [
        {
          "column": "Product Type",
          "keep": [
            "simple",
            "variable",
            "bom"
          ],
          "skip": [
            "kit",
            "non-inventory"
          ]
        },
        {
          "column": "State",
          "keep": [
            "Active",
            "Inactive",
            "Archived"
          ],
          "skip": [
            "Deleted"
          ]
        }
      ],
      "wide": {
        "blockStart": "after-label",
        "warehouses": {
          "1 MIL1": "MIL1",
          "2 Cambridge Warehouse": "CBG",
          "3 Restock": "RES",
          "4 Quarantaine Cambridge": "QAR",
          "5 RXT2": "RXT2"
        },
        "blockColumns": {
          "qty": "Quantity"
        },
        "totals": {
          "qty": "Quantity"
        },
        "uniqueBy": "sku"
      },
      "nameColumn": "Product",
      "nonStock": {
        "column": "Product Type",
        "value": "non-inventory"
      },
      "ghostRows": {
        "column": "Product Type",
        "ghost": "Unknown",
        "quantityColumn": "Quantity"
      },
      "blankStockIsZero": true
    }
  }
}
`

export const QOBLEX_BUNDLES_MAP = `{
  "formatVersion": 1,
  "source": "qoblex",
  "datasets": {
    "products": {
      "expectedHeaders": [
        "Product Name",
        "SKU",
        "Bundled Quantity",
        "Total in Stock",
        "Allocated",
        "Available",
        "Cost",
        "Weight",
        "Line Type"
      ],
      "columns": {
        "sku": "SKU",
        "name": "Product Name",
        "type": "Line Type",
        "weight": "Weight"
      },
      "rowSelect": {
        "column": "Line Type",
        "keep": [
          "Bundle",
          "BillOfMaterial"
        ],
        "skip": [
          "Part"
        ]
      },
      "valueMaps": {
        "type": {
          "Bundle": "KIT",
          "BillOfMaterial": "BOM"
        }
      }
    },
    "recipe-lines": {
      "expectedHeaders": [
        "Product Name",
        "SKU",
        "Bundled Quantity",
        "Total in Stock",
        "Allocated",
        "Available",
        "Cost",
        "Weight",
        "Line Type"
      ],
      "columns": {
        "componentSku": "SKU",
        "qty": "Bundled Quantity"
      },
      "rowSelect": {
        "column": "Line Type",
        "keep": [
          "Part"
        ],
        "skip": [
          "Bundle",
          "BillOfMaterial"
        ]
      },
      "parentFrom": {
        "column": "Line Type",
        "parentValues": [
          "Bundle",
          "BillOfMaterial"
        ],
        "skuColumn": "SKU",
        "into": "parentSku"
      }
    }
  }
}
`

export const QOBLEX_INCOMING_STOCK_MAP = `{
  "formatVersion": 1,
  "source": "qoblex",
  "datasets": {
    "purchase-order-lines": {
      "expectedHeaders": [
        "Product variant",
        "SKU",
        "Created on",
        "Received on",
        "Due On",
        "Purchase Order",
        "Status",
        "Ordered Quantity",
        "Received Quantity",
        "Price",
        "Discount (%)",
        "Supplier",
        "Supplier Reference"
      ],
      "columns": {
        "orderKey": "Purchase Order",
        "supplierName": "Supplier",
        "status": "Status",
        "sku": "SKU",
        "qtyOrdered": "Ordered Quantity",
        "qtyReceived": "Received Quantity",
        "unitCostForeign": "Price",
        "lineDiscountPercent": "Discount (%)",
        "supplierRef": "Supplier Reference",
        "createdOn": "Created on",
        "expectedDelivery": "Due On"
      },
      "constants": {
        "destinationWarehouseCode": "MIL1"
      },
      "dateFormats": {
        "createdOn": "ddd, MMM D YYYY",
        "expectedDelivery": "ddd, MMM D YYYY"
      },
      "valueMaps": {
        "status": {
          "Approved": "OPEN",
          "PartiallyReceived": "OPEN",
          "Closed": "CLOSED"
        }
      }
    }
  }
}
`

/**
 * The map for the incoming-stock file RENDERED FROM THE API. It differs from the hand-export map above in two ways. The API knows each order's cost lines (shipping, discount), so the file carries
 * their net amount in three trailing `Order Cost` columns, which a hand-downloaded export cannot. And the API knows each order's receiving location, so the file carries a
 * `Ship To` column (the location's name) and the destination warehouse is read from it (MIL1 or RES) instead of the constant MIL1. Lines are in pieces, with `Purchase Unit` and `Pieces per Unit`
 * columns (blank for a line in pieces). A hand-downloaded export has none of these columns and keeps the constant map; the reconciliation pack's copy is that one.
 */
export const QOBLEX_API_INCOMING_STOCK_MAP = `{
  "formatVersion": 1,
  "source": "qoblex",
  "datasets": {
    "purchase-order-lines": {
      "expectedHeaders": [
        "Product variant",
        "SKU",
        "Created on",
        "Received on",
        "Due On",
        "Purchase Order",
        "Status",
        "Ordered Quantity",
        "Received Quantity",
        "Price",
        "Discount (%)",
        "Supplier",
        "Supplier Reference",
        "Ship To",
        "Order Cost",
        "Order Cost Description",
        "Order Cost Kind",
        "Purchase Unit",
        "Pieces per Unit"
      ],
      "columns": {
        "orderKey": "Purchase Order",
        "supplierName": "Supplier",
        "status": "Status",
        "sku": "SKU",
        "qtyOrdered": "Ordered Quantity",
        "qtyReceived": "Received Quantity",
        "unitCostForeign": "Price",
        "lineDiscountPercent": "Discount (%)",
        "supplierRef": "Supplier Reference",
        "createdOn": "Created on",
        "expectedDelivery": "Due On",
        "orderCostForeign": "Order Cost",
        "orderCostDescription": "Order Cost Description",
        "orderCostKind": "Order Cost Kind",
        "purchaseUnit": "Purchase Unit",
        "purchaseUnitFactor": "Pieces per Unit",
        "destinationWarehouseCode": "Ship To"
      },
      "dateFormats": {
        "createdOn": "ddd, MMM D YYYY",
        "expectedDelivery": "ddd, MMM D YYYY"
      },
      "valueMaps": {
        "status": {
          "Approved": "OPEN",
          "PartiallyReceived": "OPEN",
          "Closed": "CLOSED"
        },
        "destinationWarehouseCode": {
          "1 MIL1": "MIL1",
          "3 Restock": "RES",
          "": ""
        }
      }
    }
  }
}
`

export const QOBLEX_CONTACTS_MAP = `{
  "formatVersion": 1,
  "source": "qoblex",
  "datasets": {
    "suppliers": {
      "expectedHeaders": [
        "Purchase Tax Class Name",
        "Currency",
        "Minimum Order Value",
        "Company name",
        "Contact person",
        "Phone number",
        "Email",
        "Wholesale or Retail",
        "Tax Number",
        "EOIR",
        "Price List Name",
        "Account Manager Name",
        "Payment Term Name",
        "Discount",
        "Notes",
        "Website",
        "Fax Number",
        "Shipping Address Line1",
        "Shipping Address Line2",
        "Shipping Address City",
        "Shipping Address State",
        "Shipping Address ZipCode",
        "Shipping Address Phone Number",
        "Shipping Address Mobile Number",
        "Shipping Address Country",
        "Billing Address Line1",
        "Billing Address Line2",
        "Billing Address City",
        "Billing Address State",
        "Billing Address ZipCode",
        "Billing Address Phone Number",
        "Billing Address Mobile Number",
        "Billing Address Country"
      ],
      "columns": {
        "name": "Company name",
        "contactName": "Contact person",
        "email": "Email",
        "phone": "Phone number",
        "currency": "Currency",
        "vatNumber": "Tax Number",
        "paymentTermsDays": "Payment Term Name",
        "addressLine1": "Shipping Address Line1",
        "addressLine2": "Shipping Address Line2",
        "city": "Shipping Address City",
        "county": "Shipping Address State",
        "postcode": "Shipping Address ZipCode",
        "country": "Shipping Address Country",
        "notes": "Notes",
        "purchaseTaxType": "Purchase Tax Class Name"
      },
      "rowSelect": {
        "column": "Wholesale or Retail",
        "keep": [
          "Wholesale"
        ]
      },
      "valueMaps": {
        "paymentTermsDays": {
          "": "",
          "NONE": "",
          "30 days net": "30"
        },
        "purchaseTaxType": {
          "": "",
          "Purchase Tax": "INPUT2",
          "Zero Rated Purchase": "ZERORATEDINPUT",
          "No VAT": "NONE"
        }
      }
    }
  }
}
`

export const QOBLEX_NATIVE_MAP_FILES = {
  'stock-on-hand': { file: 'maps/qoblex-stock-on-hand.map.json', text: QOBLEX_STOCK_ON_HAND_MAP },
  bundles: { file: 'maps/qoblex-bundles.map.json', text: QOBLEX_BUNDLES_MAP },
  'incoming-stock': { file: 'maps/qoblex-incoming-stock.map.json', text: QOBLEX_API_INCOMING_STOCK_MAP },
  contacts: { file: 'maps/qoblex-contacts.map.json', text: QOBLEX_CONTACTS_MAP },
} as const
