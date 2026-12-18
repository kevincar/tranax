
/* global Item, waitForElement, Transaction, waitForElementNot */

class OrderValidationError extends Error {
    constructor(orderNumber, field, value) {
        super(`Order ${orderNumber}: required field "${field}" could not be extracted (value: ${value}).`);
        this.name = "OrderValidationError";
        this.orderNumber = orderNumber;
        this.field = field;
        this.value = value;
    }
}

class Order {
    static get fieldSchema() {
        return {
            required: ["subtotal_final", "tax", "total"],
            optional: ["subtotal_initial", "savings", "delivery_fee", "minimum_Fee", "bag_fee", "driver_tip"]
        };
    }

    constructor(orderNumber, orderDate, orderType, subtotal_initial, savings, subtotal_final, delivery_fee, minimum_fee, bag_fee, tax, driver_tip, total, items, transactions) {
        this.orderNumber = orderNumber;
        this.orderDate = orderDate;
        this.orderType = orderType;
        this.subtotal_initial = subtotal_initial;
        this.savings = savings;
        this.subtotal_final = subtotal_final;
        this.delivery_fee = delivery_fee;
        this.minimum_Fee = minimum_fee;
        this.bag_fee = bag_fee;
        this.tax = tax;
        this.driver_tip = driver_tip;
        this.total = total;
        this.items = items;
        this.transactions = transactions;
    }

    static async fromPage(stub) {
        const orderNumber = document.querySelector(".print-bill-bar-id").innerText;
        const items = this.loadItems();
        const discounts = this.loadTotalSavings(items);
        let subtotalInitial = this.loadSubtotalInitial(items);
        let subtotalFinal = this.loadSubtotalFinal(items);
        if (!Number.isFinite(subtotalInitial) && Number.isFinite(subtotalFinal) && Number.isFinite(discounts)) {
            subtotalInitial = subtotalFinal + discounts;
        }
        if (!Number.isFinite(subtotalFinal) && Number.isFinite(subtotalInitial) && Number.isFinite(discounts)) {
            subtotalFinal = subtotalInitial - discounts;
        }

        const orderData = {
            subtotal_initial: subtotalInitial,
            savings: this.loadSavings(items),
            subtotal_final: subtotalFinal,
            delivery_fee: this.loadDeliveryFee(),
            minimum_Fee: this.loadMinimumFee(),
            bag_fee: this.loadBagFee(),
            tax: this.loadTaxes(),
            driver_tip: this.loadDriverTip(),
            total: this.loadTotal()
        };
        this.validateRequiredFields(orderNumber, orderData);

        // Capture page values before opening the charge-history panel changes the DOM.
        const transactions = await Order.loadTransactions(orderNumber);
        return new Order(
            orderNumber,
            stub.orderDate,
            stub.orderType,
            orderData.subtotal_initial,
            orderData.savings,
            orderData.subtotal_final,
            orderData.delivery_fee,
            orderData.minimum_Fee,
            orderData.bag_fee,
            orderData.tax,
            orderData.driver_tip,
            orderData.total,
            items,
            transactions
        );
    }

    static validateRequiredFields(orderNumber, orderData) {
        for (const field of this.fieldSchema.required) {
            if (!Number.isFinite(orderData[field])) {
                throw new OrderValidationError(orderNumber, field, orderData[field]);
            }
        }
    }

    static loadItems() {
        return [...document.querySelectorAll("div[data-testid='itemtile-stack']")]
            .map(element => Item.fromElement(element));
    }

    static loadItemSavings(items = null) {
        const resolvedItems = items ?? this.loadItems();
        return resolvedItems.reduce((total, item) => {
            return total + (item.included && Number.isFinite(item.discount) ? Math.abs(item.discount) : 0);
        }, 0);
    }

    static loadTotalSavings(items = null) {
        const itemSavings = this.loadItemSavings(items);
        const displayedSavings = this.loadDisplayedSavings();
        const residualSavings = Number.isFinite(displayedSavings)
            ? Math.max(Math.abs(displayedSavings) - itemSavings, 0)
            : 0;
        return itemSavings + residualSavings;
    }

    static hasSavings(items = null) {
        const savings = this.loadTotalSavings(items);
        return Number.isFinite(savings) && savings > 0;
    }

    static loadAmountForLabels(labels, root = document) {
        const normalizedLabels = labels.map(label => label.toLowerCase());
        const labelSpans = Array.from(root.querySelectorAll("span")).filter(span => {
            const text = span.textContent.trim().toLowerCase();
            return normalizedLabels.some(label => text === label || text.startsWith(`${label} `));
        });

        for (const labelSpan of labelSpans) {
            let row = labelSpan.parentElement;
            while (row != null && row !== root && row !== document.body) {
                const rowText = row.textContent.trim();
                if (rowText.length < 180) {
                    const amounts = rowText.match(/[−-]?\s*\$\s*[\d,]+(?:\.\d{1,2})?/g) ?? [];
                    if (amounts.length > 0) {
                        return parseFloat(amounts.at(-1).replace(/[$,\s]/g, "").replace("−", "-"));
                    }
                }
                row = row.parentElement;
            }
        }

        return NaN;
    }

    static async loadTransactions(orderNumber) {
        // Open Bar
        let ctaButton = document.querySelector("button[data-testid='charge-history-cta']");
        if (ctaButton != null) {
            ctaButton.click();
            await sleep(2000);
            await waitForElement("h4");

            let transactions = Transaction.fromPage(orderNumber);

            document.querySelector("button[aria-label='close panel']").click();
            await sleep(2000);
            await waitForElementNot("h4");
            return transactions;
        } else {
            return [new Transaction(
                orderNumber,
                new Date(document.querySelector("[data-testid='orderInfoCard'] h2").innerText.split(" ").slice(0, -1).join(" ")),
                "",
                "",
                "",
                this.loadTotal(),
                this.loadCardNumber()
            )]
        }
    }

    static loadSubtotalInitial(items = null) {
        const summary = this.getPaymentSummary();
        const previousSubtotal = Array.from(summary.querySelectorAll("span"))
            .find(span => /previous subtotal/i.test(span.textContent));
        const previousAmount = previousSubtotal?.textContent.match(/[−-]?\s*\$\s*[\d,]+(?:\.\d{1,2})?/);
        if (previousAmount != null) {
            return parseFloat(previousAmount[0].replace(/[$,\s]/g, "").replace("−", "-"));
        }

        const subtotal = this.loadAmountForLabels(["Subtotal"], summary);
        const savings = this.loadTotalSavings(items);
        return Number.isFinite(subtotal) && Number.isFinite(savings) ? subtotal + savings : subtotal;
    }

    static loadSubtotalFinal(items = null) {
        const summary = this.getPaymentSummary();
        const subtotalRow = summary.querySelector(".bill-order-payment-subtotal");
        const rowAmounts = subtotalRow?.textContent.match(/[−-]?\s*\$\s*[\d,]+(?:\.\d{1,2})?/g) ?? [];
        if (rowAmounts.length > 0) {
            return parseFloat(rowAmounts.at(-1).replace(/[$,\s]/g, "").replace("−", "-"));
        }

        return this.loadAmountForLabels(["Subtotal"], summary);
    }

    static getPaymentSummary() {
        const summaries = Array.from(document.querySelectorAll(".bill-order-payment-spacing"));
        return summaries.reverse().find(summary =>
            Array.from(summary.querySelectorAll("span")).some(span => /^Subtotal(?:\s|$)/i.test(span.textContent.trim()))
        ) ?? document;
    }

    static loadDisplayedSavings() {
        const summary = this.getPaymentSummary();
        const spans = Array.from(summary.querySelectorAll("span"));
        const label = spans.find(span => /^(savings|promotion)$/i.test(span.textContent.trim()));
        return label == null ? NaN : this.loadAmountForLabels([label.textContent.trim()], summary);
    }

    static loadDeliverySavings() {
        const summary = this.getPaymentSummary();
        const savingsText = Array.from(summary.querySelectorAll("span"))
            .map(span => span.textContent.trim())
            .find(text => /\bNormally\s+\$[\d,]+(?:\.\d{1,2})?\s*,?\s*Now\s+\$[\d,]+(?:\.\d{1,2})?/i.test(text));
        const match = savingsText?.match(/\bNormally\s+(\$[\d,]+(?:\.\d{1,2})?)\s*,?\s*Now\s+(\$[\d,]+(?:\.\d{1,2})?)/i);
        if (match == null) return 0;

        const normally = parseFloat(match[1].replace(/[$,]/g, ""));
        const now = parseFloat(match[2].replace(/[$,]/g, ""));
        return Number.isFinite(normally) && Number.isFinite(now)
            ? Math.max(normally - now, 0)
            : 0;
    }

    static loadSamCash() {
        const summary = this.getPaymentSummary();
        const labels = ["Sam's Cash", "Sam’s Cash", "Sams Cash"];
        const amount = this.loadAmountForLabels(labels, summary);
        if (Number.isFinite(amount)) return amount;

        const orderDetails = document.querySelector("[data-testid='orderInfoCard']");
        return orderDetails == null
            ? NaN
            : this.loadAmountForLabels(labels, orderDetails);
    }

    static loadSavings(items = null) {
        const displayedSavings = this.loadDisplayedSavings();
        const itemSavings = this.loadItemSavings(items);
        const residualSavings = Number.isFinite(displayedSavings)
            ? Math.max(Math.abs(displayedSavings) - itemSavings, 0)
            : 0;
        const samsCash = this.loadSamCash();
        const cashSavings = Number.isFinite(samsCash) ? Math.abs(samsCash) : 0;
        const deliverySavings = this.loadDeliverySavings();

        if (!Number.isFinite(displayedSavings) && cashSavings === 0 && itemSavings === 0 && deliverySavings === 0) return NaN;
        const displayedSign = Number.isFinite(displayedSavings) && displayedSavings > 0 ? 1 : -1;
        return (displayedSign * residualSavings) - cashSavings - deliverySavings;
    }

    static loadDeliveryFee() {
        return this.loadAmountForLabels(["Delivery", "Delivery fee", "Shipping"], this.getPaymentSummary()) || 0;
    }

    static loadMinimumFee() {
        return this.loadAmountForLabels(["Order minimum", "Minimum fee"], this.getPaymentSummary()) || 0;
    }

    static loadBagFee() {
        return this.loadAmountForLabels(["Bag fee"], this.getPaymentSummary()) || 0;
    }

    static loadTaxes() {
        return this.loadAmountForLabels(["Taxes", "Tax", "Sales tax"], this.getPaymentSummary());
    }

    static loadDriverTip() {
        return this.loadAmountForLabels(["Driver tip", "Tip"], this.getPaymentSummary()) || 0;
    }

    static loadTotal() {
        return this.loadAmountForLabels(["Total"], this.getPaymentSummary());
    }

    static loadCardNumber() {
        const cardDescription = document.querySelectorAll("[aria-labelledby='card-description-0']");
        if (cardDescription.length == 0) {
            console.log("No card number found!");
            return NaN;
        }
        const cardNumberFinal = Array.from(cardDescription).at(-1);
        const cardNumberText = cardNumberFinal.textContent.split(" ").at(-1);
        return parseInt(cardNumberText);
    }

    static async runPageTests() {
        const tests = [
            {
                label: "Order Number",
                run: () => document.querySelector(".print-bill-bar-id").innerText.trim()
            },
            {
                label: "Subtotal Initial",
                run: () => this.loadSubtotalInitial()
            },
            {
                label: "Savings",
                run: () => this.loadSavings()
            },
            {
                label: "Sam's Cash",
                run: () => this.loadSamCash()
            },
            {
                label: "Subtotal Final",
                run: () => this.loadSubtotalFinal()
            },
            {
                label: "Delivery Fee",
                run: () => this.loadDeliveryFee()
            },
            {
                label: "Minimum Fee",
                run: () => this.loadMinimumFee()
            },
            {
                label: "Bag Fee",
                run: () => this.loadBagFee()
            },
            {
                label: "Taxes",
                run: () => this.loadTaxes()
            },
            {
                label: "Driver Tip",
                run: () => this.loadDriverTip()
            },
            {
                label: "Total",
                run: () => this.loadTotal()
            },
            {
                label: "Card Number",
                run: () => this.loadCardNumber()
            },
            {
                label: "Items Found",
                run: () => document.querySelectorAll("div[data-testid='itemtile-stack']").length
            },
            {
                label: "Transactions Found",
                run: async () => {
                    const orderNumber = document.querySelector(".print-bill-bar-id").innerText.trim();
                    const transactions = await this.loadTransactions(orderNumber);
                    return transactions.length;
                }
            }
        ];

        const results = [];
        for (const test of tests) {
            try {
                const value = await test.run();
                results.push({
                    label: test.label,
                    result: this.serializeTestValue(value)
                });
            } catch (error) {
                results.push({
                    label: test.label,
                    result: `ERROR: ${error.message}`
                });
            }
        }

        return results;
    }

    static serializeTestValue(value) {
        if (value === undefined || value === null) {
            return "";
        }

        if (Number.isNaN(value)) {
            return "NaN";
        }

        if (value instanceof Date) {
            return value.toISOString();
        }

        if (typeof value === "object") {
            return JSON.stringify(value);
        }

        return String(value);
    }

    static toItemTSV(orders) {
        return [Order.itemHeaderText, ...orders.map(e => e.itemRowText)].join("\n");
    }

    static toTranTSV(orders) {
        return [Order.tranHeaderText, ...orders.map(e => e.tranRowText)].join("\n");
    }

    static get itemHeaderText() {
        const headerNames = [
            "orderNumber",
            "orderDate",
            "orderType",
            Item.headerText,
            "subtotal_initial",
            "savings",
            "subtotal_final",
            "delivery_fee",
            "minimum_fee",
            "bag_fee",
            "tax",
            "driver_tip",
            "total"
        ];
        return headerNames.join("\t")
    }

    static get tranHeaderText() {
        return [
            "orderNumber",
            "orderType",
            Transaction.headerText
        ].join("\t")
    }

    get orderId() {
        return parseInt(this.orderNumber.replace(/-/g, "").match(/\d+/)[0]);
    }

    get itemRowText() {
        return this.items.map(e => [
            this.orderNumber,
            this.orderDate.toISOString(),
            this.orderType,
            e.rowText,
            this.subtotal_initial,
            this.savings,
            this.subtotal_final,
            this.delivery_fee,
            this.minimum_Fee,
            this.bag_fee,
            this.tax,
            this.driver_tip,
            this.total
        ].join("\t")).join("\n");
    }

    get tranRowText() {
        return this.transactions.map(e => [
            this.orderNumber,
            this.orderType,
            e.rowText
        ].join("\t")).join("\n");
    }
}
