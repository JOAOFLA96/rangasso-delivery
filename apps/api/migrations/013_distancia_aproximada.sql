-- Taxa por km medida num endereço que o Google não achou exato (rua parecida, só o CEP ou só o bairro).
-- O painel avisa para conferir o endereço com o cliente antes de despachar.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_distance_approx boolean NOT NULL DEFAULT false;
