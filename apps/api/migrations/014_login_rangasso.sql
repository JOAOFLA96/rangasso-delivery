-- Pedido do dono (16/12/2026): o login do painel passa a ser o nome de usuário "rangasso" em vez do e-mail.
-- Troca só o login (a senha continua a mesma até o dono trocar no painel). Só age se a loja tiver
-- exatamente um dono ativo cujo login ainda é um e-mail, e se "rangasso" ainda não estiver em uso.
UPDATE admin_users u SET email = 'rangasso'
 WHERE u.role = 'owner' AND u.active AND u.email LIKE '%@%'
   AND (SELECT count(*) FROM admin_users o WHERE o.store_id = u.store_id AND o.role = 'owner' AND o.active) = 1
   AND NOT EXISTS (SELECT 1 FROM admin_users x WHERE x.email = 'rangasso');
