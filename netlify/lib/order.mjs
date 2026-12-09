// Server-side order validation and pricing. Prices always come from
// data/catalog.json, never from the browser.
import catalog from '../../data/catalog.json' with { type: 'json' };

const MAX_LINES = 20;
const MAX_QTY = 10;
const REG_PATTERN = /^[A-Z0-9 ]{1,10}$/;
const PHONE_PATTERN = /^[0-9 +()-]{7,20}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UK_POSTCODE_PATTERN = /^[A-Z]{1,2}[0-9][A-Z0-9]?[0-9][A-Z]{2}$/;

export class OrderError extends Error {}

// "ol1 2ab" -> "OL1 2AB", or '' if it isn't a UK postcode
export function normalisePostcode(value) {
    const compact = String(value ?? '').toUpperCase().replace(/\s+/g, '');
    if (!UK_POSTCODE_PATTERN.test(compact)) return '';
    return `${compact.slice(0, -3)} ${compact.slice(-3)}`;
}

// Straight-line distance between two points, in miles
function distanceMiles(a, b) {
    const rad = (deg) => (deg * Math.PI) / 180;
    const dLat = rad(b.latitude - a.latitude);
    const dLng = rad(b.longitude - a.longitude);
    const h = Math.sin(dLat / 2) ** 2
        + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLng / 2) ** 2;
    return 2 * 3958.8 * Math.asin(Math.sqrt(h));
}

// Delivery is free within freeRadiusMiles of the shop (data/catalog.json).
// The postcode is located with postcodes.io, a free public API built on ONS/Ordnance Survey data.
// If it can't be found or the lookup fails, the standard delivery charge applies.
// Returns { amount, miles, found } where found is true, false (unknown postcode) or null (lookup failed).
export async function deliveryQuote(postcode) {
    const { price, freeRadiusMiles, shop } = catalog.delivery;
    try {
        const res = await fetch(`https://api.postcodes.io/postcodes/${encodeURIComponent(postcode)}`, {
            signal: AbortSignal.timeout(4000),
        });
        if (res.status === 404) return { amount: price, miles: null, found: false };
        if (!res.ok) return { amount: price, miles: null, found: null };
        const { result } = await res.json();
        if (result?.latitude == null) return { amount: price, miles: null, found: false };
        const miles = distanceMiles(shop, result);
        return { amount: miles <= freeRadiusMiles ? 0 : price, miles: Math.round(miles * 10) / 10, found: true };
    } catch (err) {
        return { amount: price, miles: null, found: null };
    }
}

function clean(value, max) {
    return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

// Price of one configured line (one set of plates), in pence
export function linePrice(plate, opts) {
    const qt = catalog.quantityTypes[opts.quantityType];
    // Front and rear plates each have their own size/shape
    const sizes = qt.sides.reduce((sum, side) => sum + catalog.plateSizes[opts.sizes[side]].perPlate, 0);
    const extrasPerPlate = catalog.borders[opts.border].perPlate + catalog.fixingKits[opts.fixingKit].perPlate;
    // Tint is charged once per set, whether it's one plate or a pair
    return plate[qt.price] + sizes + extrasPerPlate * qt.plates + catalog.tints[opts.tint].perSet;
}

function validateItem(item) {
    const plate = catalog.plates[item?.productSlug];
    if (!plate) throw new OrderError('Your basket contains a product we no longer sell. Please remove it.');

    const o = item.options || {};
    // Baskets saved before front/rear sizes existed have one plateSize (and maybe a hex plateShape)
    const legacySize = o.plateShape === 'hex' ? 'hex' : (o.plateSize || 'standard');
    const opts = {
        quantityType: o.quantityType,
        sizes: { front: o.frontSize || legacySize, rear: o.rearSize || legacySize },
        border: o.border || 'none',
        plateType: o.plateType || (plate.showOnly ? 'show' : 'legal'),
        tint: o.tint || 'none',
        request: clean(o.request, 300),
        fixingKit: o.fixingKit,
        customSize: clean(o.customSize, 40),
    };
    if (!catalog.quantityTypes[opts.quantityType]) throw new OrderError(`Please choose how many plates for ${plate.name}.`);
    if (plate[catalog.quantityTypes[opts.quantityType].price] == null) {
        throw new OrderError(`${plate.name} are only sold as a pair. Please edit this item and choose Front + Rear.`);
    }
    const sides = catalog.quantityTypes[opts.quantityType].sides;
    for (const side of sides) {
        if (!catalog.plateSizes[opts.sizes[side]]) throw new OrderError(`Invalid ${side} plate size/shape for ${plate.name}.`);
    }
    if (!catalog.borders[opts.border]) throw new OrderError(`Invalid border option for ${plate.name}.`);
    if (!catalog.plateTypes[opts.plateType]) throw new OrderError(`Please choose legal or show plate for ${plate.name}.`);
    if (!catalog.tints[opts.tint]) throw new OrderError(`Invalid tint option for ${plate.name}.`);
    if (plate.tintIncluded && opts.tint !== 'none') opts.tint = 'none';
    if (opts.plateType === 'legal' && (plate.showOnly || opts.tint !== 'none')) {
        throw new OrderError(`Tinted plates are show plates only. Please choose Show Plate for ${plate.name}.`);
    }
    if (!catalog.fixingKits[opts.fixingKit]) throw new OrderError(`Invalid fixing kit for ${plate.name}.`);
    if (sides.some((side) => opts.sizes[side] === 'custom') && !opts.customSize) {
        throw new OrderError(`Please enter the custom size for ${plate.name}.`);
    }

    const registration = clean(item.plateText, 20).toUpperCase();
    if (!REG_PATTERN.test(registration)) {
        throw new OrderError(`"${registration}" is not a valid registration. Use letters, numbers and spaces only.`);
    }

    const quantity = Number(item.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QTY) {
        throw new OrderError(`Quantity must be between 1 and ${MAX_QTY}.`);
    }

    const qt = catalog.quantityTypes[opts.quantityType];
    return {
        plate,
        opts,
        registration,
        quantity,
        plateCount: qt.plates * quantity,
        unitAmount: linePrice(plate, opts),
    };
}

// Returns a validated order: { items, fulfilment, fitting, plateCount, customer, notes }
export function validateOrder(body) {
    if (!body || typeof body !== 'object') throw new OrderError('Invalid request.');

    const { items, fulfilment, fitting } = body;
    if (!Array.isArray(items) || items.length === 0) throw new OrderError('Your basket is empty.');
    if (items.length > MAX_LINES) throw new OrderError(`Maximum ${MAX_LINES} items per order.`);
    if (fulfilment !== 'collection' && fulfilment !== 'delivery') {
        throw new OrderError('Please choose collection or delivery.');
    }
    if (fitting && fulfilment !== 'collection') {
        throw new OrderError('Fitting is only available with collection.');
    }

    const c = body.customer || {};
    const customer = {
        fullName: clean(c.fullName, 100),
        email: clean(c.email, 200),
        phone: clean(c.phone, 20),
        address: fulfilment === 'delivery' ? clean(c.address, 200) : '',
        postcode: fulfilment === 'delivery' ? normalisePostcode(c.postcode) : '',
    };
    if (!customer.fullName) throw new OrderError('Please enter your full name.');
    if (!EMAIL_PATTERN.test(customer.email)) throw new OrderError('Please enter a valid email address.');
    if (!PHONE_PATTERN.test(customer.phone)) throw new OrderError('Please enter a valid phone number.');
    if (fulfilment === 'delivery' && !customer.address) {
        throw new OrderError('Please enter your delivery address.');
    }
    if (fulfilment === 'delivery' && !customer.postcode) {
        throw new OrderError('Please enter a valid UK postcode.');
    }

    const validated = items.map(validateItem);
    const plateCount = validated.reduce((n, i) => n + i.plateCount, 0);
    return {
        items: validated,
        fulfilment,
        fitting: Boolean(fitting),
        plateCount,
        customer,
        notes: clean(body.notes, 450),
    };
}

export function describeItem(item) {
    const { opts } = item;
    const sizeLabel = (key) => (key === 'custom' ? `Custom (${opts.customSize})` : catalog.plateSizes[key].label);
    const sizes = catalog.quantityTypes[opts.quantityType].sides
        .map((side) => `${side === 'front' ? 'Front' : 'Rear'}: ${sizeLabel(opts.sizes[side])}`);
    return [
        `${item.quantity} x ${item.plate.name}`,
        catalog.quantityTypes[opts.quantityType].label,
        item.registration,
        ...sizes,
        catalog.plateTypes[opts.plateType].label,
        catalog.tints[opts.tint].label,
        catalog.borders[opts.border].label,
        catalog.fixingKits[opts.fixingKit].label,
    ].join(' | ');
}

export { catalog };
