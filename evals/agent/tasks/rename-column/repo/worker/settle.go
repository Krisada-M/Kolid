package worker

import "context"

func Settle(ctx context.Context, conn Conn, id string) error {
	_, err := conn.Exec(ctx, "UPDATE invoices SET amount = 0 WHERE id = $1", id)
	return err
}
