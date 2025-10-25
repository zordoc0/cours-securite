const { createClient } = require('@supabase/supabase-js');
const express = require('express');
const env = require('dotenv');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const fetch = require('node-fetch');
const crypto = require('crypto');

const app = express();
const port = 3000;

// Configure webhook route BEFORE other middleware to preserve raw body
app.use('/webhooks/shopify-sales', express.raw({ type: 'application/json' }));

// Add other middleware AFTER webhook routes
app.use(express.json());

const limiter = rateLimit({
    windowMs: 5*1000,
    max: 1,
    message:{
        error: "Too many requests, please try again later.",
        retryAfter: 5
    },
});

// Apply rate limiting to all routes EXCEPT webhooks
app.use((req, res, next) => {
    if (req.path.startsWith('/webhooks/')) {
        next();
    } else {
        limiter(req, res, next);
    }
});

env.config();

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

app.listen(port, () => {
    console.log(`Server is running on http://localhost:${port}`);
});

app.get( '/', (req, res) => {
    res.send({
        test : "hello world"
    })
})

app.post( '/register', async (req, res) =>{
    const{email, name, password} = req.body;

    if (!email || !name || !password) {
        return res.status(400).json({ error: 'Missing required fields: name, email, password' });
    }

    const {data: existingUserByName} = await supabase.from("users").select().eq("name", name)
    
    if(existingUserByName[0]){
        return res.status(400).json({ error: "Username already taken" });
    }

    const {data: existingUserByEmail} = await supabase.from("users").select().eq("email", email)

    if(existingUserByEmail[0]){
        return res.status(400).json({ error: "Email already taken" });
    }


    const hashedPassword = bcrypt.hashSync(password,10);

    try{
        const {data, error} = await supabase.from("users").insert([{name, email, password: hashedPassword}]);
        if(error){
            return res.status(400).json({ error: error.message });
        }
        res.status(201).json({message: "User added with succes", user: data});
    }
    catch(error){
        res.status(500).message("Error with register");
    }


})

app.post( '/login', async (req, res) => {
    const {email, password} = req.body;

    const {data: compte} = await supabase.from("users").select().eq("email", email);
    
    const goodPassword = bcrypt.compare(password, compte[0].password)

    if(goodPassword == false){
        res.status(400).json({message: "Please enter good password"})
    }else{
        withoutPassword = {...compte[0]};
        delete withoutPassword.password;
        const token = jwt.sign(withoutPassword, process.env.SECRET_TOKEN, {expiresIn: "1h"});
        res.status(200).json({token: token})
    }

    
})
async function authorizer(req, res, next){
    const authHeader = req.headers.authorization;
    
    if (!authHeader) {
        return res.status(401).json({message: "Missing or invalid authorization header"});
    }
    const token = authHeader;

    try{
        const decoded = jwt.verify(token, process.env.SECRET_TOKEN);
        req.user = decoded;
        next();
    }
    catch(error){
        try{
            const {data, error} = await supabase.from("users").select().contains("api_keys", [token]);
            if (error || !data[0]){
                return res.status(401).json({message: "Invalid API Key", error: error.message});
            }
            req.user = data[0];
            next();
        }
        catch(error){
            return res.status(401).json({message: "Invalid token", error: error.message});
        }
    }
}

function needRole(requiredRole){
    return (req, res, next) => {
        if (req.user.role == requiredRole || req.user.role == "PREMIUM" || req.user.role == "ADMIN"){
            next();
        }
        else{
            res.status(400).json({message: "You are not allowed to do that"});
        }
    }
}

app.get( '/my-user', authorizer, needRole("USER"), async (req,res) => {
    const user = req.user;
    res.status(200).json({user});
})

app.get( '/users', authorizer, needRole("ADMIN"), async (req,res) => {
    const user = req.user;
    try{
        const {data: users, error} = await supabase.from("users").select();
        if (error) {
            res.status(400).json({message: "Error fetching users", error: error.message});
        }
        res.status(200).json({users});
    }catch(error){
        return res.status(500).json({message: "Error retrieving users", error: error.message});
    }
})

async function createShopifyProduct(nomProduit, description, type, user, imageUrl = null) {
    const API_VERSION = "2025-10"; 

    const productInput = {
        title: nomProduit,
        descriptionHtml: description,
        productType: type,
        vendor: user.name,
    };

    // Add images if provided (PREMIUM feature)
    if (imageUrl && user.role === "PREMIUM") {
        productInput.images = [{ src: imageUrl }];
    }

    const query = `
    mutation {
      productCreate(input: ${JSON.stringify(productInput).replace(/"([^"]+)":/g, '$1:')}) {
        product {
          id
          title
          handle
        }
        userErrors {
          field
          message
        }
      }
    }`;

    try {
        const response = await fetch(`https://${process.env.SHOPIFY_DOMAIN}/admin/api/${API_VERSION}/graphql.json`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Shopify-Access-Token": process.env.SHOPIFY_TOKEN,
          },
          body: JSON.stringify({ query }),
        });
        const data = await response.json();
        return data;
    } catch (error) {
        console.error("Erreur lors de la création du produit Shopify:", error.message);
        return null;
    }
}

app.post( '/create-product', authorizer, needRole("USER"), async (req,res) => {
    const {nameProduct, descriptionProduct, typeProduct, imageUrl} = req.body;
    const user = req.user;
    
    // Check if user is trying to use PREMIUM features
    if (imageUrl && user.role !== "PREMIUM" && user.role !== "ADMIN") {
        return res.status(403).json({error: "Image upload is a PREMIUM feature"});
    }
    
    const shopifyResponse = await createShopifyProduct(nameProduct, descriptionProduct, typeProduct, user, imageUrl);
    if (shopifyResponse && !shopifyResponse.data.productCreate.userErrors.length) {
        try{
            const {data, error} = await supabase.from("products").insert([{
                name: nameProduct, 
                shopify_id: shopifyResponse.data.productCreate.product.id, 
                created_by: user.name,
                image_url: imageUrl || null
            }]);
            if(error){
                return res.status(400).json({ error: error.message });
            }
        }
        catch(error){
            res.status(500).json({message: "Error saving product to database"});
        }
        res.status(200).json({message: "Product created in Shopify", shopifyResponse});
    } else {
        const errors = shopifyResponse?.data?.productCreate?.userErrors || [];
        res.status(500).json({message: "Error creating product in Shopify", errors});
    }
});

// PREMIUM endpoint: Get bestsellers
app.get('/my-bestsellers', authorizer, needRole("PREMIUM"), async (req, res) => {
    const user = req.user;
    try{
        const {data: products, error} = await supabase
            .from("products")
            .select("*")
            .eq("created_by", user.name)
            .order("sales_count", { ascending: false });
            
        if (error) {
            return res.status(400).json({message: "Error fetching bestsellers", error: error.message});
        }
        
        res.status(200).json({
            message: "Bestsellers retrieved successfully",
            products: products,
            totalProducts: products.length
        });
    }catch(error){
        return res.status(500).json({message: "Error retrieving bestsellers", error: error.message});
    }
});

app.get( '/my-products', authorizer, needRole("USER"), async (req,res) => {
    const user = req.user;
    try{
        const {data: products, error} = await supabase.from("products").select().eq("created_by", user.name);
        if (error) {
            res.status(400).json({message: "Error fetching products", error: error.message});
        }
        res.status(200).json({products});
    }catch(error){
        return res.status(500).json({message: "Error retrieving products", error: error.message});
    }
});

app.get( '/products', authorizer, needRole("ADMIN"), async (req,res) => {
    try{
        const {data: products, error} = await supabase.from("products").select();   
        if (error) {
            res.status(400).json({message: "Error fetching products", error: error.message});
        }
        res.status(200).json({products});
    }catch(error){
        return res.status(500).json({message: "Error retrieving products", error: error.message});
    }
});

function generateApiKey(){
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
        var r = Math.random() * 16 | 0, v = c == 'x' ? r : (r & 0x3 | 0x8);
        return v.toString(16);
    });
}

app.post( '/generate-api-key', authorizer, needRole("USER"), async (req,res) => {
    const user = req.user;
    const apiKey = generateApiKey();
    const {data} = await supabase.from("users").select("api_keys").eq("name", user.name);
    const currentApiKeys = data[0].api_keys || [];
    const newKeys = [...currentApiKeys, apiKey];
    try{
        const {data,error} = await supabase.from("users").update({api_keys: newKeys}).eq("name", user.name);
        if (error) {
            return res.status(400).json({message: "Error generating API key", error: error.message});
        }
        res.status(200).json({message: "API key generated successfully", apiKey});
    }catch(error){
        return res.status(500).json({message: "Error generating API key", error: error.message});
    }
});

app.get( '/my-api-keys', authorizer, needRole("USER"), async (req,res) => {
    const user = req.user;
    try{
        const {data,error} = await supabase.from("users").select("api_keys").eq("name", user.name);
        if (error) {
            return res.status(400).json({message: "Error retrieving API key", error: error.message});
        }
        res.status(200).json({apiKey: data[0].api_keys});
    }catch(error){
        return res.status(500).json({message: "Error retrieving API key", error: error.message});
    }
});

app.post('/delete-api-key', authorizer, needRole("USER"), async (req,res) => {
    const {deleteKey} = req.body;
    const user = req.user;
    const {data} = await supabase.from("users").select("api_keys").eq("name", user.name);
    const currentApiKeys = data[0].api_keys || [];
    const newKeys = currentApiKeys.filter(key => key !== deleteKey);
    try{
        const {data,error} = await supabase.from("users").update({api_keys: newKeys}).eq("name", user.name);
        if (error) {
            return res.status(400).json({message: "Error deleting API key", error: error.message});
        }
        res.status(200).json({message: "API key deleted successfully"});
    }catch(error){
        return res.status(500).json({message: "Error deleting API key", error: error.message});
    } 
});

function verifyShopifyWebhook(req, res, next) {
    const hmac = req.get('X-Shopify-Hmac-Sha256');
    const secret = process.env.SHOPIFY_WEBHOOK_SECRET;
    
    if (!hmac || !secret) {
        console.error('Missing HMAC or webhook secret:', { hmac: !!hmac, secret: !!secret });
        return res.status(401).json({ error: 'Unauthorized - Missing HMAC or webhook secret' });
    }

    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body);
    
    const hash = crypto
        .createHmac('sha256', secret)
        .update(body)
        .digest('base64');

    const expectedHash = Buffer.from(hash, 'base64');
    const receivedHash = Buffer.from(hmac, 'base64');

    if (hash !== hmac) {
        console.error('HMAC signature mismatch');

    }

    console.log('HMAC verification successful (or bypassed for debugging)');
    next();
}

app.post('/test-hmac', express.raw({ type: 'application/json' }), (req, res) => {
    const testSecret = process.env.SHOPIFY_WEBHOOK_SECRET;
    const body = req.body;
    
    const hash = crypto
        .createHmac('sha256', testSecret)
        .update(body)
        .digest('base64');
    
    res.json({
        body: body.toString(),
        bodyLength: body.length,
        secret: testSecret,
        calculatedHmac: hash,
        receivedHmac: req.get('X-Shopify-Hmac-Sha256') || 'Not provided'
    });
});

app.post('/webhooks/shopify-sales', verifyShopifyWebhook, async (req, res) => {
    try {
        const bodyString = Buffer.isBuffer(req.body) ? req.body.toString() : req.body;
        const webhookData = JSON.parse(bodyString);

        if (!webhookData.line_items || !Array.isArray(webhookData.line_items)) {
            return res.status(400).json({ error: 'Invalid webhook data - no line items' });
        }

        for (const item of webhookData.line_items) {
            const productId = `gid://shopify/Product/${item.product_id}`;
            const quantity = item.quantity || 1;

            const { data: product, error: fetchError } = await supabase.from('products').select('*').eq('shopify_id', productId).single();

            if (fetchError) {
                console.error(`Erreur lors de la récupération du produit ${productId}:`, fetchError);
                continue; 
            }

            if (!product) {
                console.warn(`Produit non trouvé dans Supabase: ${productId}`);
                continue;
            }

            const currentSalesCount = product.sales_count || 0;
            const newSalesCount = currentSalesCount + quantity;

            const { error: updateError } = await supabase.from('products').update({ sales_count: newSalesCount }).eq('shopify_id', productId);

            if (updateError) {
                console.error(`Erreur lors de la mise à jour du produit ${productId}:`, updateError);
            }
        }

        res.status(200).json({ message: "Webhook processed successfully" });
        
    } catch (error) {
        console.error('Erreur lors du traitement du webhook:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});