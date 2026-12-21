CREATE TABLE products (
  product_id SERIAL PRIMARY KEY,
  user_id INT NOT NULL,
  brand VARCHAR(255) NOT NULL,
  model VARCHAR(255) NOT NULL,
  serial_number VARCHAR(255),
  store_name VARCHAR(255),
  purchase_date DATE NOT NULL,
  receipt_image_url VARCHAR(500) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE
);
CREATE INDEX idx_products_user_id ON products(user_id);
ALTER TABLE products ENABLE ROW LEVEL SECURITY;
