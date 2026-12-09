// GET /api/delivery-quote?postcode=OL2+5LW -> delivery price for a postcode, used by the basket page.
// Checkout recalculates this itself, so the basket can't change what's charged.
import { catalog, deliveryQuote, normalisePostcode } from '../lib/order.mjs';

export default async (req) => {
    const postcode = normalisePostcode(new URL(req.url).searchParams.get('postcode'));
    if (!postcode) return Response.json({ error: 'Please enter a valid UK postcode.' }, { status: 400 });

    const quote = await deliveryQuote(postcode);
    return Response.json({
        postcode,
        ...quote,
        freeRadiusMiles: catalog.delivery.freeRadiusMiles,
    });
};

export const config = { path: '/api/delivery-quote' };
