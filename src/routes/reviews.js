import { Router } from 'express';
import { Review } from '../models/Review.js';
import { Order } from '../models/Order.js';
import { Product } from '../models/Product.js';
import { crudRouter } from './_crud.js';
import { asyncHandler } from '../middleware/asyncHandler.js';

const base = crudRouter(Review, {
  searchFields: ['text'],
  filterKeys: ['status', 'pid', 'cid', 'rating', 'verified'],
  defaultSort: { at: -1 },
});

export const reviewsRouter = Router();

// DATA-03/REV-01: recompute Product.rating + Product.reviews + verifiedReviews from
// the Published reviews. Called whenever a review moderation decision changes.
async function recomputeProductRating(pid) {
  if (!pid) return;
  const published = await Review.find({ pid, status: 'Published' }).lean();
  const count = published.length;
  const verifiedCount = published.filter((r) => r.verified).length;
  const avg = count ? (published.reduce((a, r) => a + (r.rating || 0), 0) / count) : 0;
  await Product.updateOne({ _id: pid }, { $set: {
    reviews: count,
    verifiedReviews: verifiedCount,
    rating: avg ? avg.toFixed(1) : '0',
  } });
}

// REV-01: create a review only against a delivered order line by that customer.
// Overrides crudRouter POST so the verified flag is set from the actual order.
reviewsRouter.post('/', asyncHandler(async (req, res) => {
  const { pid, cid, oid, rating, text } = req.body || {};
  if (!pid || !cid || !oid || !rating) return res.status(400).json({ error: 'pid, cid, oid and rating are required' });
  const order = await Order.findById(oid).lean();
  if (!order || order.cid !== cid) return res.status(400).json({ error: 'Order does not belong to this customer' });
  if (order.status !== 'Delivered') return res.status(400).json({ error: 'Review only allowed after delivery' });
  const boughtLine = order.items.some((it) => it.pid === pid);
  if (!boughtLine) return res.status(400).json({ error: 'This product was not in the order' });
  const _id = req.body._id || `R${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const doc = await Review.create({
    _id, pid, cid, oid,
    verified: true,
    rating: Number(rating),
    text: String(text || ''),
    at: new Date().toISOString(),
    status: 'Pending',
  });
  res.status(201).json(doc.toObject());
}));

reviewsRouter.post('/:id/approve', asyncHandler(async (req, res) => {
  const r = await Review.findByIdAndUpdate(req.params.id, { $set: { status: 'Published' } }, { new: true }).lean();
  if (!r) return res.status(404).json({ error: 'Review not found' });
  await recomputeProductRating(r.pid); // DATA-03
  res.json(r);
}));
reviewsRouter.post('/:id/reject', asyncHandler(async (req, res) => {
  const r = await Review.findByIdAndUpdate(req.params.id, { $set: { status: 'Rejected' } }, { new: true }).lean();
  if (!r) return res.status(404).json({ error: 'Review not found' });
  await recomputeProductRating(r.pid); // DATA-03 — removes a previously-published review's contribution
  res.json(r);
}));
reviewsRouter.post('/:id/reply', asyncHandler(async (req, res) => {
  const { reply } = req.body;
  const r = await Review.findByIdAndUpdate(req.params.id, { $set: { reply: String(reply || '') } }, { new: true }).lean();
  if (!r) return res.status(404).json({ error: 'Review not found' });
  res.json(r);
}));
reviewsRouter.post('/bulk/:action', asyncHandler(async (req, res) => {
  const { ids } = req.body;
  const target = { approve: 'Published', reject: 'Rejected' }[req.params.action];
  if (!target || !Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'Invalid request' });
  const affected = await Review.find({ _id: { $in: ids } }).select('pid').lean();
  await Review.updateMany({ _id: { $in: ids } }, { $set: { status: target } });
  const pids = [...new Set(affected.map((r) => r.pid).filter(Boolean))];
  for (const pid of pids) await recomputeProductRating(pid); // DATA-03
  res.json({ ok: true });
}));

// Admin-authored review. The shop adds these on behalf of customers who
// phoned / DM'd / walked in with feedback. No order verification —
// admin is trusted. Defaults to Published so it lands on the PDP
// immediately (the admin already "moderated" it by writing it). Stored
// with `authorName` so the public feed shows the admin-chosen display
// name without needing a Customer doc.
reviewsRouter.post('/admin-create', asyncHandler(async (req, res) => {
  const body = req.body || {};
  const pid = String(body.pid || '').trim();
  const rating = Math.round(Number(body.rating) || 0);
  const text = String(body.text || '').trim().slice(0, 2000);
  const name = String(body.name || '').trim().slice(0, 100);
  const statusIn = String(body.status || 'Published').trim();
  const status = ['Pending', 'Published', 'Rejected'].includes(statusIn) ? statusIn : 'Published';
  if (!pid) return res.status(400).json({ error: 'pid is required' });
  if (!(rating >= 1 && rating <= 5)) return res.status(400).json({ error: 'Rating must be between 1 and 5' });
  const prod = await Product.findById(pid).select('_id').lean();
  if (!prod) return res.status(400).json({ error: `Unknown product ${pid}` });
  const _id = `R${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const doc = await Review.create({
    _id, pid,
    cid: null, oid: null,
    verified: false,
    authorName: name,
    rating,
    text,
    at: new Date().toISOString(),
    status,
  });
  if (status === 'Published') await recomputeProductRating(pid);
  res.status(201).json(doc.toObject());
}));

// Hard delete a review (replaces the Reject flow in the admin UI).
// Recomputes the product's aggregated rating so a deleted Published
// review drops out of the average immediately.
reviewsRouter.delete('/:id', asyncHandler(async (req, res) => {
  const r = await Review.findById(req.params.id).lean();
  if (!r) return res.status(404).json({ error: 'Review not found' });
  await Review.deleteOne({ _id: req.params.id });
  if (r.pid) await recomputeProductRating(r.pid);
  res.json({ ok: true, deleted: req.params.id });
}));

// Bulk delete for the admin's "Delete selected" button on the Reviews
// page. Same recompute pattern as the single delete above, batched per
// affected product so we don't re-aggregate the same product twice.
reviewsRouter.post('/bulk/delete', asyncHandler(async (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'ids[] required' });
  const affected = await Review.find({ _id: { $in: ids } }).select('pid').lean();
  const del = await Review.deleteMany({ _id: { $in: ids } });
  const pids = [...new Set(affected.map((r) => r.pid).filter(Boolean))];
  for (const pid of pids) await recomputeProductRating(pid);
  res.json({ ok: true, deleted: del.deletedCount });
}));

reviewsRouter.use('/', base);
