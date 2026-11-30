// Read-only audit of what's currently in the DB — used to plan the
// pre-launch wipe. Lists products so the user can pick which to keep,
// and counts every transactional collection that would be cleared.
//
// Usage (from backend/):
//   node scripts/pre-launch-audit.js

import 'dotenv/config';
import mongoose from 'mongoose';
import { Product } from '../src/models/Product.js';
import { Customer } from '../src/models/Customer.js';
import { Order } from '../src/models/Order.js';
import { Return } from '../src/models/Return.js';
import { ShipEvent } from '../src/models/ShipEvent.js';
import { Coupon } from '../src/models/Coupon.js';
import { Review } from '../src/models/Review.js';
import { Article } from '../src/models/Article.js';
import { Piece } from '../src/models/Piece.js';
import { Movement } from '../src/models/Movement.js';

async function main() {
  await mongoose.connect(process.env.MONGO_URI);

  console.log('\n=== Products ===');
  const products = await Product.find({}).select('_id name status price').sort({ _id: 1 }).lean();
  for (const p of products) {
    console.log(`  ${p._id.padEnd(10)}  ${String(p.status || '-').padEnd(10)}  ₹${p.price ?? '-'}  ${p.name || '(unnamed)'}`);
  }
  console.log(`  TOTAL: ${products.length} products`);

  console.log('\n=== What a wipe would delete ===');
  const counts = {
    'Customers': await Customer.countDocuments({}),
    'Orders': await Order.countDocuments({}),
    'Returns': await Return.countDocuments({}),
    'Ship events': await ShipEvent.countDocuments({}),
    'Coupons': await Coupon.countDocuments({}),
    'Reviews': await Review.countDocuments({}),
    'Articles (journal)': await Article.countDocuments({}),
    'Pieces (stock)': await Piece.countDocuments({}),
    'Movements (stock log)': await Movement.countDocuments({}),
  };
  for (const [k, v] of Object.entries(counts)) console.log(`  ${k.padEnd(25)} ${v}`);

  await mongoose.disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
