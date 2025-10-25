const crypto = require('crypto');
require('dotenv').config();

const secret = process.env.SHOPIFY_WEBHOOK_SECRET;

// Données de test simple
const data = {
  "id": 123456,
  "line_items": [
    {
      "product_id": 14775196385645,
      "quantity": 2
    }
  ]
};

const body = JSON.stringify(data);
const signature = crypto.createHmac('sha256', secret).update(body, 'utf8').digest('base64');

console.log('=== COPIEZ ÇA DANS POSTMAN ===');
console.log('URL: http://localhost:3000/webhooks/shopify-sales');
console.log('Header: X-Shopify-Hmac-Sha256:', signature);
console.log('Body:', body);